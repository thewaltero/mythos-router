// Model-free entry point. No provider configuration or model SDK import.
export {
  applyExternalAgentActions,
  parseExternalAgentInput,
  type ApplyExternalAgentOptions,
  type SWDApplyResult,
} from './commands/swd.js';
export { validateExternalAgentInput, validateTaskContractForActions, type TaskContract } from './action-schema.js';
export { SWDEngine, parseActions, applyExactPatch, type FileAction, type SWDRunResult } from './swd.js';
export { verifyReceipt, verifyReceiptState, verifyReceiptChain, readReceipt, readReceipts } from './receipts.js';
export { planUndo, executeUndo, undoReceipt } from './receipt-undo.js';
export { createWorkspaceContext } from './workspace.js';
