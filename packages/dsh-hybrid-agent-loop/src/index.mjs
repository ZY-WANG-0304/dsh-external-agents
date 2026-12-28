import { AssistantStreamAttempt } from './loop.mjs';
import { executionHost } from './compatibility.mjs';
import { executeExternalCliTurn as execute } from './external-driver.mjs';

export function executeExternalCliTurn(params) {
  return execute(params, executionHost(params, AssistantStreamAttempt));
}

export {
  AgentLoop as HybridAgentLoop,
  default,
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
  CLI_BINDING_RECORD_TYPE,
  KNOWN_CONTEXT_FORMS,
  assembleTurnInputItems,
  buildHandoffSummary,
  extractContextMetadata,
  extractPromptPayload,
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
