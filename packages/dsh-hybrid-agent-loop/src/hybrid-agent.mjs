import { liveSteering } from './live-steer.mjs';
import { filterTurnInputItems, renderDefaultTurnPrompt } from './turn-input.mjs';
/**
 * HybridLoopAgent — implements DSH's `Agent` interface and drives each turn
 * either through the standard native ReAct LLM loop OR through `ExternalCliDriver`
 * depending on the session's active `ModelSelection.provider`.
 *
 * Switching between native DSH models and local CLI agents (Codex/Claude/Antigravity)
 * mid-session works seamlessly on the exact same DSH Session!
 */

import { AgentModel, agentEvents, assembleContextFor } from '@deepseek-ai/dsh-agent';
import {
  LlmError,
  createAssistantMessage,
  createDeveloperMessage,
  errorChain,
  markAgentLoopRequest,
} from '@deepseek-ai/dsh-llm';
import { createScope } from '@deepseek-ai/dsh-scope';
import { ToolCallRecovery, canonicalHeader, headerEquals } from '@deepseek-ai/dsh-session';
import { renderContextSections, renderPrompt } from '@deepseek-ai/dsh-system-prompt';
import { ToolActivationError, ToolBatchExecutionError } from '@deepseek-ai/dsh-tools';
import { deepFreeze } from '@deepseek-ai/dsh-util-values';
import { AssistantStreamAttempt } from './assistant-stream.mjs';
import { executeExternalCliTurn, extractPromptPayload, readCliBinding } from './external-driver.mjs';
import { HybridLoopInbox } from './inbox.mjs';
import { RuntimeContextProjection, SystemPromptProjection } from './runtime-context.mjs';

function requestProposal(header) {
  if (header.adapterDefaults === undefined) return header.config;
  const proposal = { ...header.config };
  if (header.adapterDefaults.reasoningEffort === true) delete proposal.reasoningEffort;
  if (header.adapterDefaults.maxTokens === true) delete proposal.maxTokens;
  return proposal;
}

function abortedCancelCause(signal) {
  if (!signal.aborted) return undefined;
  const cause = signal.reason;
  if (!cause || typeof cause !== 'object') return { kind: 'user' };
  switch (cause.kind) {
    case 'user':
    case 'parent':
    case 'disposed':
      return { kind: cause.kind };
    case 'hook':
      return { kind: 'hook', reason: cause.reason };
    default:
      return { kind: 'user' };
  }
}

export class HybridLoopAgent {
  /**
   * @param {any} loopCtx
   * @param {string} id
   * @param {any} options
   * @param {any} session
   * @param {{ modelSelection: () => any; inbox: () => any }} projections
   * @param {number} lastTurn
   * @param {AbortSignal} lifetimeSignal
   */
  constructor(loopCtx, id, options, session, projections, lastTurn, lifetimeSignal) {
    this.loopCtx = loopCtx;
    this.id = id;
    this.options = options;
    this.session = session;
    this.lifetimeSignal = lifetimeSignal;
    this.requestSurfaceGeneration = session.surface.contentGeneration;
    this.dispatch = agentEvents(loopCtx, this);
    this.scope = createScope(loopCtx, this);
    this.ctx = this.scope.ctx;
    this.model = new AgentModel(projections.modelSelection, session, options);
    this.inbox = new HybridLoopInbox(projections.inbox, session, this.dispatch);
    this.phase = { kind: 'idle', lastTurn };
    this.activityDone = Promise.resolve();
    this.requestHeaderLogged = false;
    this.runtimeContext = new RuntimeContextProjection(this.ctx, session);
    this.systemPrompt = new SystemPromptProjection(session);
    this.assistantStreamRevision = 0;
    this.assistantAttemptCounter = 0;
    this.frozenMessages = new WeakSet();
    /** @type {((text: string, imageAttachments?: any[], items?: readonly any[]) => Promise<void>) | null} */
    this.liveSteerHandler = null;
  }

  get status() {
    return this.phase.kind === 'idle' || this.phase.kind === 'maintenance' ? 'idle' : 'running';
  }

  setPhase(next) {
    const previousStatus = this.status;
    this.phase = next;
    const status = this.status;
    if (status !== previousStatus) {
      this.dispatch.emit('agent/status', { status });
    }
  }

  send(message, target, wakeup) {
    const wakingAfterAbort = wakeup && this.phase.kind !== 'idle' && this.phase.abort.signal.aborted;
    const resolvedTarget = wakingAfterAbort ? 'next-turn' : target;
    this.inbox.splice(resolvedTarget, Infinity, 0, [message]);
    if (wakeup && resolvedTarget === 'next-step') {
      const inserted = this.inbox.nextStep.at(-1);
      if (inserted?.id === message.id) this.liveSteerHandler?.offer(inserted);
    }
    if (wakeup) this.wakeDriver(wakingAfterAbort);
  }

  followup(input) {
    this.send(input, 'next-turn', true);
  }

  steer(input) {
    this.send(input, 'next-step', true);
  }

  inject(input) {
    this.send(input, 'next-step', false);
  }

  cancel(cause, options = {}) {
    try {
      if (!options.keepInbox) this.inbox.clear();
    } finally {
      if (this.phase.kind !== 'idle') {
        if (!options.keepInbox) this.phase.wakeRequested = false;
        this.phase.abort.abort(cause);
      }
    }
  }

  runMaintenance(job) {
    if (this.phase.kind !== 'idle') throw new Error(`agent "${this.id}" already has active work`);
    const done = Promise.withResolvers();
    const maintenance = {
      kind: 'maintenance',
      abort: new AbortController(),
      lastTurn: this.phase.lastTurn,
      wakeRequested: false,
    };
    this.setPhase(maintenance);
    this.activityDone = done.promise;
    return (async () => {
      try {
        return await job(maintenance.abort.signal);
      } finally {
        this.setPhase({ kind: 'idle', lastTurn: maintenance.lastTurn });
        const cause = abortedCancelCause(maintenance.abort.signal);
        if (cause?.kind !== 'disposed' && maintenance.wakeRequested && this.inbox.hasPending) {
          this.wakeDriver();
        }
        done.resolve();
      }
    })();
  }

  wakeDriver(wakeAfterAbort = false) {
    if (this.lifetimeSignal.aborted) return;
    if (this.phase.kind !== 'idle') {
      const reason = abortedCancelCause(this.phase.abort.signal);
      if (reason?.kind !== 'disposed' && (this.phase.kind === 'maintenance' || wakeAfterAbort)) {
        this.phase.wakeRequested = true;
      }
      return;
    }
    const driver = Promise.withResolvers();
    this.activityDone = driver.promise;
    this.setPhase({
      kind: 'running',
      abort: new AbortController(),
      turn: this.phase.lastTurn,
      step: 0,
      wakeRequested: false,
    });
    this.loopCtx.agents
      .withInitiator(this, () => this.kick())
      .then(driver.resolve, driver.reject);
  }

  async whenIdle() {
    let activity;
    do {
      await (activity = this.activityDone);
    } while (activity !== this.activityDone);
  }

  throwError(error) {
    const turn = this.phase.kind === 'running' ? this.phase.turn : this.phase.lastTurn;
    const step = this.phase.kind === 'running' ? this.phase.step : 0;
    this.dispatch.emit('agent/error', { turn, step, error });
    throw error;
  }

  async kick() {
    try {
      while (await this.turn()) {
        // continue draining queued turns
      }
    } catch {
      // Contained at driver boundary after agent/error emission
    } finally {
      if (this.phase.kind === 'running') {
        const { turn, wakeRequested } = this.phase;
        this.setPhase({ kind: 'idle', lastTurn: turn });
        if (wakeRequested && this.inbox.hasPending) this.wakeDriver();
      }
    }
  }

  isExternalSelection(selection) {
    const externalAgents = this.loopCtx.get?.('externalAgents');
    return Boolean(externalAgents?.isExternalProvider(selection?.provider));
  }

  async turn() {
    if (this.phase.kind !== 'running') {
      this.throwError(new Error(`agent "${this.id}": turn without driver reservation`));
    }
    const phase = this.phase;
    const { signal } = phase.abort;
    signal.throwIfAborted();
    const turn = phase.turn + 1;
    try {
      this.session.append('turn/start', { turn });
    } catch (error) {
      this.throwError(error);
    }
    phase.turn = turn;
    let turnEnds = null;

    try {
      const selection = this.model.current();
      if (selection === undefined) {
        throw new Error(
          `agent "${this.id}" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection`,
        );
      }

      if (this.isExternalSelection(selection)) {
        const claimed = this.inbox.claim('next-turn', turn);
        const decision = await this.dispatch.waterfall(
          'agent/pre-step',
          {
            messages: claimed,
            turn,
            step: 1,
            signal,
            modelSelection: selection,
          },
          () => Promise.resolve({ kind: 'enter', messages: claimed }),
        );
        signal.throwIfAborted();
        if (decision.kind === 'reject') {
          turnEnds = { kind: 'blocked' };
          return false;
        }
        const enteredMessages = Array.isArray(decision.messages) ? decision.messages : claimed;
        if (enteredMessages.length === 0) {
          turnEnds = { kind: 'completed' };
          return false;
        }
        const result = await executeExternalCliTurn({
          ctx: this.loopCtx,
          agent: this,
          session: this.session,
          dispatch: this.dispatch,
          turn,
          selection,
          claimedMessages: enteredMessages,
          signal,
          nextAttempt: () => ++this.assistantAttemptCounter,
          nextRevision: () => ++this.assistantStreamRevision,
          onStepChange: (stepNumber) => {
            if (this.phase.kind === 'running') this.phase.step = stepNumber;
          },
          requestHeaderLogged: this.requestHeaderLogged,
          onSteerReady: (handle, options) => {
            this.liveSteerHandler?.close();
            if (!handle) {
              this.liveSteerHandler = null;
              return;
            }
            const host = {
              lifetime: this.lifetimeSignal,
              head: () => this.inbox.nextStep[0],
              onDiscard: listener => {
                this.inbox.discardListeners.add(listener);
                return () => this.inbox.discardListeners.delete(listener);
              },
              admit: () => true,
              acknowledge: message => {
                if (host.head() !== message) return;
                this.inbox.mutate('next-step', 0, 1, [], false);
                this.dispatch.emit('agent/inbox/claimed', { message, turn });
                this.session.append('user/message', message, { surfaceOp: 'append' });
              },
              report: error => this.loopCtx.logger?.warn?.('Live steer failed', error),
            };
            this.liveSteerHandler = liveSteering(host, handle, signal, signal,
              () => this.phase.kind === 'running', messages => {
                const payload = extractPromptPayload(messages, this.loopCtx);
                const items = filterTurnInputItems(payload.items, options.filterOptions);
                const { prompt, attachments } = renderDefaultTurnPrompt(items);
                if (prompt || attachments.length) return { text: prompt, imageAttachments: attachments, items };
              }, options);
            return this.liveSteerHandler;
          },
        });
        this.requestHeaderLogged = result.requestHeaderLogged;
        this.requestSurfaceGeneration = this.session.surface.contentGeneration;
        turnEnds = result.turnEndReason;
      } else {
        const providerId = selection?.provider;
        const hasNativeAdapter = this.loopCtx.llm
          ?.listProviders?.()
          .some((item) => item.id === providerId);
        if (!hasNativeAdapter) {
          const binding = readCliBinding(this.session);
          if (binding?.provider === providerId) {
            throw new Error(
              `External coding agent driver for "${providerId}" is not installed or enabled. Switch models or re-enable the driver plugin.`,
            );
          }
        }
        turnEnds = await this.runNativeReactTurn(phase, turn, signal);
      }
    } catch (error) {
      const cause = abortedCancelCause(signal);
      if (cause !== undefined) {
        turnEnds = { kind: 'aborted', reason: cause };
        throw error;
      }
      turnEnds = {
        kind: 'error',
        error:
          error instanceof LlmError
            ? error.failure
            : {
                message: errorChain(error),
                code:
                  error instanceof ToolActivationError
                    ? error.code
                    : typeof error?.code === 'string' && error.code
                      ? error.code
                      : 'UNKNOWN',
                ...(Number.isSafeInteger(error?.status) && error.status >= 100 && error.status <= 599
                  ? { status: error.status }
                  : {}),
              },
      };
      this.throwError(error);
    } finally {
      this.liveSteerHandler = null;
      try {
        this.session.append('turn/end', { turn, reason: turnEnds ?? { kind: 'completed' } });
      } catch (error) {
        this.throwError(error);
      }
    }

    if (!this.inbox.hasPending) return false;
    phase.abort = new AbortController();
    phase.wakeRequested = false;
    phase.step = 0;
    return true;
  }

  /**
   * Standard DSH ReAct turn loop for native LLM adapters (`deepseek-*`, `openai`, etc.).
   */
  async runNativeReactTurn(phase, turn, signal) {
    let turnEnds = null;
    let target = 'next-turn';
    while (true) {
      signal.throwIfAborted();
      const step = phase.step + 1;
      const decision = await this.preStep(target, { turn, step });
      if (decision.kind === 'reject') {
        return { kind: 'blocked' };
      }
      try {
        if (turnEnds && decision.messages.length === 0) break;
        if (phase.step === 0 && decision.messages.length === 0) {
          return { kind: 'completed' };
        }
        signal.throwIfAborted();
        this.session.append('step/start', { turn, step });
        phase.step = step;
        const toolRecovery = new ToolCallRecovery();
        const stopRecovery = this.ctx.on('session/event', (session, event) => {
          if (session === this.session) toolRecovery.observe(event);
        });
        try {
          const stepEnd = await this.nativeStep(decision);
          if (turnEnds === null || turnEnds.kind !== 'max-tokens') turnEnds = stepEnd;
        } catch (error) {
          try {
            for (const event of toolRecovery.results()) {
              this.session.append('tool/result', event.data, {
                surfaceOp: 'append',
                ...(event.sourceEventSeqs === undefined
                  ? {}
                  : { sourceEventSeqs: event.sourceEventSeqs }),
              });
            }
          } catch (recoveryError) {
            throw new AggregateError(
              [error, recoveryError],
              'Step failed and its pending tool results could not be recorded',
              { cause: error },
            );
          }
          throw error;
        } finally {
          stopRecovery();
          this.session.append('step/end', { turn, step });
        }
      } finally {
        decision.toolSet.dispose();
      }
      signal.throwIfAborted();
      if (turnEnds && this.inbox.nextStep.length === 0) {
        await this.dispatch.serial('agent/turn-stopping', { turn, signal });
        signal.throwIfAborted();
      }
      if (turnEnds && this.inbox.nextStep.length === 0) break;
      target = 'next-step';
    }
    return turnEnds ?? { kind: 'completed' };
  }

  async preStep(target, position) {
    if (this.phase.kind !== 'running') {
      throw new Error(`agent "${this.id}": pre-step outside running phase`);
    }
    const signal = this.phase.abort.signal;
    const claimed = this.inbox.claim(target, position.turn);
    const selection = this.model.current();
    if (selection === undefined) {
      throw new Error(`agent "${this.id}" has no provider/model`);
    }
    const toolSet = await this.loopCtx.tools.resolve({
      agent: this,
      modelSelection: selection,
      signal,
    });
    try {
      const assembly = await this.loopCtx.systemPrompt.assemble({
        ...assembleContextFor(this, signal),
        modelSelection: selection,
        toolSet,
      });
      signal.throwIfAborted();
      const decision = await this.dispatch.waterfall(
        'agent/pre-step',
        { messages: claimed, ...position, signal, modelSelection: selection },
        () => {
          const sections = renderContextSections(assembly);
          const context = this.runtimeContext.project(sections);
          return Promise.resolve({
            kind: 'enter',
            messages: context === undefined ? claimed : [...claimed, context],
          });
        },
      );
      signal.throwIfAborted();
      if (decision.kind === 'reject') {
        toolSet.dispose();
        return decision;
      }
      return { ...decision, assembly, selection, toolSet };
    } catch (error) {
      toolSet.dispose();
      throw error;
    }
  }

  toolsChanged(tools) {
    const baseline = this.session.requestHeader();
    if (baseline === undefined) return false;
    return !headerEquals(baseline, canonicalHeader({ ...baseline, tools: [...tools] }));
  }

  async nativeStep(decision) {
    const {
      turn,
      step,
      abort: { signal },
    } = this.phase;
    signal.throwIfAborted();
    const { assembly } = decision;
    const renderedPrompt = renderPrompt(assembly);
    let firstAttempt = true;

    while (true) {
      const { config, preparedCall } = await this.prepareRequest(
        turn,
        step,
        decision.selection,
        signal,
      );
      const currentContext = this.loopCtx.systemPrompt.refreshContext(assembly, {
        ...assembleContextFor(this, signal),
        modelSelection: decision.selection,
      });
      const sections = renderContextSections(currentContext);
      const context = this.runtimeContext.project(sections);
      signal.throwIfAborted();

      const startsRequestSeries = firstAttempt && decision.startsRequestSeries === true;
      const commits = this.systemPrompt.project(renderedPrompt, {
        inHistory: preparedCall?.systemPromptUpdate === 'in-history',
        startsSeries:
          startsRequestSeries ||
          this.requestSurfaceGeneration !== this.session.surface.contentGeneration ||
          (preparedCall?.toolUpdate === undefined && this.toolsChanged(assembly.tools)),
      });
      for (const { message, intent } of commits) {
        this.session.append('system/message', { turn, step, message }, intent);
      }

      let contextAdmitted = false;
      if (firstAttempt) {
        for (const message of decision.messages) {
          if (message.source.kind === 'runtime-context') {
            if (context !== undefined && !contextAdmitted) {
              this.session.append('user/message', context, { surfaceOp: 'append' });
              contextAdmitted = true;
            }
          } else {
            this.session.append('user/message', message, { surfaceOp: 'append' });
          }
        }
      }
      if (context !== undefined && !contextAdmitted) {
        this.session.append('user/message', context, { surfaceOp: 'append' });
      }
      firstAttempt = false;

      const request = this.buildRequest(
        config,
        preparedCall,
        assembly.tools,
        { turn, step },
        startsRequestSeries,
        signal,
      );
      const live = new AssistantStreamAttempt(
        this.session.id,
        ++this.assistantAttemptCounter,
        () => ++this.assistantStreamRevision,
        turn,
        step,
        (frame) => {
          this.dispatch.emit('agent/assistant-stream', { frame });
        },
      );
      let started = false;
      try {
        const stream = preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request);
        signal.throwIfAborted();
        live.start();
        started = true;
        for await (const chunk of stream) {
          signal.throwIfAborted();
          live.push(chunk);
        }
        signal.throwIfAborted();
      } catch (error) {
        if (!started) throw error;
        try {
          if (signal.aborted) {
            const content = live.interruptedBlocks();
            if (content.length > 0) {
              live.settle('assistant/message', () =>
                this.session.append(
                  'assistant/message',
                  {
                    turn,
                    step,
                    message: createAssistantMessage({
                      content,
                      source: {
                        provider: request.provider,
                        model: request.model,
                        ...(live.replayState === undefined
                          ? {}
                          : { replayState: live.replayState }),
                      },
                    }),
                    interrupted: true,
                    ...(live.usage === undefined ? {} : { usage: live.usage }),
                    stream: live.stream,
                  },
                  { surfaceOp: 'append' },
                ).seq,
              );
            } else {
              live.settle('assistant/attempt', () =>
                this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
              );
            }
          } else {
            live.settle('assistant/attempt', () =>
              this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
            );
          }
        } catch (settlementError) {
          throw new AggregateError(
            [error, settlementError],
            'Assistant stream failed and its durable settlement was rejected',
            { cause: error },
          );
        }
        throw error;
      }

      try {
        const finish = live.finish;
        if (finish.kind === 'error' || finish.kind === 'aborted') {
          live.settle('assistant/attempt', () =>
            this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
          );
          const action = await this.dispatch.waterfall(
            'agent/request-error',
            {
              turn,
              step,
              provider: request.provider,
              failure: finish.failure,
              retryPolicy: preparedCall?.retryPolicy,
              signal,
            },
            () => Promise.resolve(undefined),
          );
          signal.throwIfAborted();
          if (action?.kind !== 'retry') {
            throw LlmError.fromFailure(finish.failure);
          }
          continue;
        }

        const message = createAssistantMessage({
          content: live.blocks(),
          source: {
            provider: request.provider,
            model: request.model,
            ...(live.replayState !== undefined ? { replayState: live.replayState } : {}),
          },
        });
        live.settle('assistant/message', () =>
          this.session.append(
            'assistant/message',
            {
              turn,
              step,
              message,
              ...(live.usage === undefined ? {} : { usage: live.usage }),
              stream: live.stream,
            },
            { surfaceOp: 'append' },
          ).seq,
        );
        if (finish.kind === 'max-tokens') return { kind: 'max-tokens' };

        const toolCalls = message.content.filter((block) => block.type === 'tool-call');
        if (toolCalls.length === 0) return { kind: 'completed' };
        const maxParallelToolCalls = this.loopCtx.agentLoop.config.maxParallelToolCalls.get();
        try {
          const result = await this.loopCtx.tools.execute({
            calls: toolCalls,
            signal,
            agent: this,
            log: { turn, step },
            maxParallelToolCalls,
            toolSet: decision.toolSet,
          });
          for (const ctxMessage of result.additionalContexts) {
            this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [ctxMessage]);
          }
          return result.concluded ? { kind: 'completed' } : null;
        } catch (error) {
          if (!(error instanceof ToolBatchExecutionError)) throw error;
          for (const ctxMessage of error.partial.additionalContexts) {
            this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [ctxMessage]);
          }
          throw error.cause;
        }
      } catch (error) {
        if (!live.ended) live.abandon();
        throw error;
      }
    }
  }

  async prepareRequest(turn, step, selection, signal) {
    const { session } = this;
    const maxTokens = this.options.maxTokens;
    const persisted = this.requestHeaderLogged
      ? requestProposal(session.requestHeader())
      : maxTokens === undefined
        ? {}
        : { maxTokens };
    const { provider: _provider, model: _model, reasoningEffort: _effort, ...controls } = persisted;
    const seedConfig = deepFreeze(structuredClone({ ...controls, ...selection }));
    const proposedConfig = await this.dispatch.waterfall(
      'agent/request',
      { turn, step, signal },
      () => Promise.resolve(seedConfig),
    );
    signal.throwIfAborted();
    if (
      proposedConfig.provider !== selection.provider ||
      proposedConfig.model !== selection.model ||
      proposedConfig.reasoningEffort !== selection.reasoningEffort
    ) {
      throw new Error(
        `agent "${this.id}": agent/request cannot override fixed model selection after step preparation`,
      );
    }
    let config;
    let preparedCall;
    try {
      preparedCall = await this.loopCtx.llm.prepareCall(proposedConfig, signal);
      config = preparedCall.config;
    } catch (error) {
      if (!(error instanceof LlmError) || error.code !== 'NO_ADAPTER') throw error;
      config = proposedConfig;
    }
    signal.throwIfAborted();
    return { config, ...(preparedCall === undefined ? {} : { preparedCall }) };
  }

  buildRequest(config, preparedCall, tools, position, startsRequestSeries, signal) {
    const { session } = this;
    const surfaceGeneration = session.surface.contentGeneration;
    const header = canonicalHeader({
      config,
      ...(preparedCall === undefined ? {} : { adapterDefaults: preparedCall.adapterDefaults }),
      ...(tools.length > 0 ? { tools } : {}),
    });
    const baseline = this.session.requestHeader();
    const startsSeries =
      startsRequestSeries || this.requestSurfaceGeneration !== surfaceGeneration;
    let headerSeq;
    if (!this.requestHeaderLogged) {
      headerSeq = this.session.append('request/header', {
        header,
        reason: baseline === undefined ? 'initial' : 'resume',
        ...(startsSeries ? { startsSeries: true } : {}),
      }).seq;
      this.requestHeaderLogged = true;
    } else if (baseline === undefined || !headerEquals(baseline, header)) {
      headerSeq = this.session.append('request/header', {
        header,
        reason: 'change',
        ...(startsSeries ? { startsSeries: true } : {}),
      }).seq;
    } else if (startsSeries) {
      this.session.append('request/header', { header, reason: 'series' });
    }
    if (baseline !== undefined && headerSeq !== undefined) {
      const previousNames = new Set(baseline.tools?.map((tool) => tool.name));
      const currentNames = new Set(tools.map((tool) => tool.name));
      const additions = tools
        .filter((tool) => !previousNames.has(tool.name))
        .map((tool) => ({ type: 'tool-addition', toolName: tool.name }));
      const removals = (baseline.tools ?? [])
        .filter((tool) => !currentNames.has(tool.name))
        .map((tool) => ({ type: 'tool-removal', toolName: tool.name }));
      if (additions.length > 0 || removals.length > 0) {
        session.append(
          'developer/message',
          {
            ...position,
            message: createDeveloperMessage({
              source: { kind: 'tool-registry' },
              content: [...additions, ...removals],
            }),
            ...(additions.length > 0 ? { headerSeq } : {}),
          },
          { surfaceOp: 'append' },
        );
      }
    }
    this.requestSurfaceGeneration = surfaceGeneration;

    const contextWindow = preparedCall?.context?.contextWindow;
    const systemPromptUpdate = preparedCall?.systemPromptUpdate;
    const requestContext = {
      provider: config.provider,
      model: config.model,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(systemPromptUpdate === undefined ? {} : { systemPromptUpdate }),
    };
    const previousContext = session.requestContext();
    if (
      previousContext?.provider !== requestContext.provider ||
      previousContext?.model !== requestContext.model ||
      previousContext?.contextWindow !== requestContext.contextWindow ||
      previousContext?.systemPromptUpdate !== requestContext.systemPromptUpdate
    ) {
      session.append('request/context', requestContext);
    }
    signal.throwIfAborted();

    deepFreeze(header);
    const boundaryMessages = session.deriveMessages();
    for (const message of boundaryMessages) {
      if (this.frozenMessages.has(message)) continue;
      deepFreeze(message);
      this.frozenMessages.add(message);
    }
    Object.freeze(boundaryMessages);
    return markAgentLoopRequest(
      Object.freeze({
        ...header.config,
        messages: boundaryMessages,
        toolHistory: session.toolHistory(),
        ...(header.tools !== undefined ? { tools: header.tools } : {}),
        sessionId: this.session.id,
        signal,
      }),
    );
  }
}
