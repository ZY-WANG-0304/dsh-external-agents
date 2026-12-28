import { executeExternalCliTurn, readCliBinding, resolveCliExecutionPolicy } from './external-driver.mjs';
export { CliInputError, CliPermissionError } from './external-driver.mjs';

export function selectTurnRoute(agent, current, route) {
  const registry = agent.loopCtx.get('externalAgents');
  if (registry?.unfinishedHostWork?.size) {
    registry.checkHostWork(agent.session.id, resolveCliExecutionPolicy(agent.loopCtx, agent.session).cwd);
  }
  if (!route.selection) {
    route.external = Boolean(registry?.isExternalProvider(current.provider));
    if (!route.external && !agent.loopCtx.llm.listProviders().some(item => item.id === current.provider)
        && readCliBinding(agent.session)?.provider === current.provider) {
      throw new Error(`External coding agent driver for "${current.provider}" is not installed or enabled. Switch models or re-enable the driver plugin.`);
    }
    route.selection = current;
    if (route.external) route.driver = registry.getDriverByProvider(current.provider);
  } else if (route.external) {
    if (current.provider === route.selection.provider) route.selection = current;
  } else if (!registry?.isExternalProvider(current.provider)) {
    route.selection = current;
  } else if (registry.isExternalProvider(route.selection.provider)) {
    throw new Error('Native provider changed ownership during this turn');
  }
  return route;
}

export function takeLiveAdmission(route, claimed, step) {
  const admission = route.liveAdmission;
  if (!admission) return;
  delete route.liveAdmission;
  if (!claimed.includes(admission.message)) return;
  if ('error' in admission) throw admission.error;
  if (admission.decision.kind === 'reject') return admission.decision;
  if (claimed.length === 1 && admission.step === step && admission.eligibleNow()) return admission.decision;
}

function isLiveSteerEligibleDecision(decision, message) {
  if (!decision || decision.kind !== 'enter' || decision.startsRequestSeries) return false;
  if (!Array.isArray(decision.messages) || decision.messages.length === 0) return false;
  let matched = 0;
  for (const entry of decision.messages) {
    if (entry?.id === message.id) {
      matched += 1;
    } else {
      const kind = typeof entry?.source?.kind === 'string' ? entry.source.kind.trim() : '';
      if (!kind || kind === 'user' || kind === 'retry') return false;
    }
  }
  return matched === 1;
}

export function executionHost(params, StreamAttempt) {
  const { agent, turn, session, nextAttempt, nextRevision, dispatch, selection, route = {} } = params;
  return {
    pendingClaim: () => agent.inbox.readState().claim.pending,
    markFailed() { agent.phase.externalFailed = true; },
    createStream: step => new StreamAttempt(session.id, nextAttempt(), nextRevision, turn, step,
      frame => dispatch.emit('agent/assistant-stream', { frame })),
    live: {
      lifetime: agent.lifetimeSignal,
      head: () => agent.inbox.nextStep[0],
      async admit(message, signal, eligibleNow) {
        const step = agent.phase.step + 1;
        const messages = [message];
        let decision;
        try {
          decision = await dispatch.waterfall('agent/pre-step', {
            turn, step, signal, messages, modelSelection: selection,
          }, async () => ({ kind: 'enter', messages }));
        } catch (error) {
          if (!signal.aborted && agent.inbox.nextStep[0] === message) route.liveAdmission = { message, error };
          return false;
        }
        if (signal.aborted || agent.inbox.nextStep[0] !== message) return false;
        route.liveAdmission = { message, decision, step, eligibleNow };
        return step === agent.phase.step + 1 && isLiveSteerEligibleDecision(decision, message);
      },
      admittedMessages(message) {
        return route.liveAdmission?.message === message && route.liveAdmission.decision?.kind === 'enter'
          ? [...route.liveAdmission.decision.messages]
          : [message];
      },
      acknowledge(message, admittedMessages) {
        delete route.liveAdmission;
        const isDefault =
          !Array.isArray(admittedMessages) ||
          (admittedMessages.length === 1 && admittedMessages[0] === message);
        if (isDefault) agent.inbox.acknowledgeLive(message, turn);
        else agent.inbox.acknowledgeLive(message, turn, admittedMessages);
      },
      onDiscard: schedule => agent.ctx.on('agent/inbox/discarded', ({ agent: owner }) => {
        if (owner === agent) schedule();
      }),
      report: error => agent.dispatch.emit('agent/error', { turn, step: agent.phase.step, error }),
    },
  };
}

export async function executeSelectedTurn(agent, route, turn, signal, claimedMessages, step, StreamAttempt) {
  const params = {
    route,
    expectedDriver: route.driver,
    ctx: agent.loopCtx,
    agent,
    session: agent.session,
    dispatch: agent.dispatch,
    turn,
    selection: route.selection,
    claimedMessages,
    step,
    signal,
    nextAttempt: () => ++agent.assistantAttemptCounter,
    nextRevision: () => ++agent.assistantStreamRevision,
    onStepChange(stepNumber) {
      if (agent.phase.kind === 'running') agent.phase.step = stepNumber;
    },
    requestHeaderLogged: agent.requestHeaderLogged,
    onSteerReady(handler) { agent.liveSteerHandler = handler; },
  };
  const result = await executeExternalCliTurn(params, executionHost(params, StreamAttempt));
  agent.requestHeaderLogged = result.requestHeaderLogged;
  agent.requestSurfaceGeneration = agent.session.surface.contentGeneration;
  return result.turnEndReason;
}
