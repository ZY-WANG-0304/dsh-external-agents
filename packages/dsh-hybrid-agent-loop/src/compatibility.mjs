import { agentCarrier } from '@deepseek-ai/dsh-agent';
import { executeExternalCliTurn, readCliBinding } from './external-driver.mjs';
export { CliInputError, CliPermissionError } from './external-driver.mjs';

export function selectTurnRoute(agent, current, route) {
  const registry = agent.loopCtx.get('externalAgents');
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

export function executionHost(params, StreamAttempt) {
  const { agent, turn, session, nextAttempt, nextRevision, dispatch } = params;
  return {
    pendingClaim: () => agent.inbox.readState().claim.pending,
    markFailed() { agent.phase.externalFailed = true; },
    createStream: step => new StreamAttempt(session.id, nextAttempt(), nextRevision, turn, step,
      frame => dispatch.emit('agent/assistant-stream', { frame })),
    live: {
      lifetime: agent.lifetimeSignal,
      head: () => agent.inbox.nextStep[0],
      canOffer: () => !agent.loopCtx.events.dispatch('waterfall', [agentCarrier(agent), 'agent/pre-step']).length,
      acknowledge: message => agent.inbox.acknowledgeLive(message, turn),
      onDiscard: schedule => agent.ctx.on('agent/inbox/discarded', ({ agent: owner }) => {
        if (owner === agent) schedule();
      }),
      report: error => agent.dispatch.emit('agent/error', { turn, step: agent.phase.step, error }),
    },
  };
}

export async function executeSelectedTurn(agent, route, turn, signal, claimedMessages, step, StreamAttempt) {
  const params = {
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
