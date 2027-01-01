import { Service } from '@deepseek-ai/cordis';
import AgentLoop, { AssistantStreamAttempt } from './loop.mjs';
import { installCompact } from './compact.mjs';
import { executionHost } from './compatibility.mjs';
import { executeExternalCliTurn as execute } from './external-driver.mjs';

export function executeExternalCliTurn(params) {
  return execute(params, executionHost(params, AssistantStreamAttempt));
}

export {
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
  HybridLoopAgent,
  HybridLoopInbox,
  inboxProjectionDefinition,
} from './loop.mjs';
export {
  DRIVERS_CONFIG_PATH,
  DRIVERS_LIST_PATH,
  DRIVERS_REFRESH_MODELS_PATH,
  DriverVirtualLlmAdapter,
  EXTERNAL_AGENTS_CONTRACT_VERSION,
  ExternalAgentsService,
  SUPPORTED_CONTRACT_VERSIONS,
} from './registry.mjs';
export {
  BG_TASK_RECORD_TYPE,
  CLI_BINDING_RECORD_TYPE,
  CURRENT_PROCESS_BOOT_ID,
  KNOWN_CONTEXT_FORMS,
  assembleTurnInputItems,
  buildHandoffSummary,
  classifyContextTag,
  collectActiveBackgroundTasks,
  extractContextMetadata,
  extractPromptPayload,
  filterTurnInputItems,
  formatContextItemText,
  mapMessagesToTurnItems,
  readCliBinding,
  renderDefaultTurnPrompt,
  resolveCliExecutionPolicy,
} from './external-driver.mjs';
export {
  DEFAULT_HANDOFF_TOKEN_CAP,
  HISTORY_TOOL_NAME,
  buildBudgetedHandoff,
  computeHandoffCharBudget,
  estimateTokens,
} from './handoff-budget.mjs';
export { createBackgroundEventHub } from './background-events.mjs';
export { createHostJobsMirror } from './host-jobs-mirror.mjs';

export class HybridAgentLoop extends AgentLoop {
  async [Service.init]() {
    await super[Service.init]();
    installCompact(this.runtime.ctx);
  }
}
export default HybridAgentLoop;
