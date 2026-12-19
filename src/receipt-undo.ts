// ─────────────────────────────────────────────────────────────
//  mythos-router :: receipt-undo.ts
//  Replay a verified SWD receipt in reverse — safely.
//
// Prior bytes come from a matching Git blob or an opt-in private snapshot.
// The plan, receipts and serialized results never need to contain those bytes.

import { findUndoContent } from './undo-content.js';
import type { WorkspaceContext } from './workspace.js';
import { SWDEngine, type FileAction, type SWDRunResult } from './swd.js';
import { reviewActions, type ActionRiskVerdict } from './security-policy.js';
import {
  assertReceiptStoreReady,
  createSWDReceipt,
  saveSWDReceipt,
  verifyReceipt,
  verifyReceiptIntegrity,
  type ReceiptFileResult,
  type ReceiptFileVerification,
  type SWDReceipt,
} from './receipts.js';
import { isGitRepo, getCurrentBranch, getLatestHash } from './git.js';
import { resolveWorkspace, type WorkspaceInput } from './workspace.js';

export type UndoClassification =
  | 'restore-content'
  | 'reverse-delete' // original CREATE → reverse by deleting the created file
  | 'skip-not-applied' // original action was not a verified mutation (READ / failed)
  | 'skip-no-content' // MODIFY/DELETE — prior content is not stored in the receipt
  | 'skip-drifted' // working tree no longer matches what the receipt produced
  | 'skip-already-absent'; // CREATE reversal, but the file is already gone

export interface UndoPlanItem {
  path: string;
  originalOperation: string;
  classification: UndoClassification;
  reason: string;
  /** Present only when the item is reversible; the action that undoes it. */
  reversal?: FileAction;
  priorHash?: string;
  commit?: string;
  /** For skip-no-content under git: a manual command the operator can run. */
  gitHint?: string;
}

export interface UndoPlan {
  receiptId: string;
  integrityOk: boolean;
  rolledBack: boolean;
  items: UndoPlanItem[];
  /** Items that produced a reversal action (subset of `items`). */
  reversible: UndoPlanItem[];
}

export interface UndoExecution {
  applied: boolean;
  ok: boolean;
  blocked: Array<{ path: string; operation: string; reason: string }>;
  result?: SWDRunResult;
  receipt?: { id: string; path: string };
  errors: string[];
}

export interface UndoOutcome {
  plan: UndoPlan;
  execution: UndoExecution;
}

function gitContext(rootDir: string): { branch?: string; commit?: string } | undefined {
  if (!isGitRepo(rootDir)) return undefined;
  const branch = getCurrentBranch(rootDir);
  const commit = getLatestHash(rootDir);
  const ctx: { branch?: string; commit?: string } = {};
  if (branch && branch !== 'unknown') ctx.branch = branch;
  if (commit && commit !== 'unknown') ctx.commit = commit;
  return ctx.branch || ctx.commit ? ctx : undefined;
}

function verificationFor(
  path: string,
  verifications: ReceiptFileVerification[],
): ReceiptFileVerification | undefined {
  return verifications.find((entry) => entry.path === path);
}

function gitRestoreHint(receipt: SWDReceipt, file: ReceiptFileResult): string | undefined {
  const commit = receipt.git?.commit;
  if (!commit || commit === 'unknown') return undefined;
  // The receipt's commit is the project's git HEAD at receipt time. We surface
  // it as a manual hint only — we never run it, because whether the prior
  // content lives at this commit or its parent depends on the session's commit
  // flow, and guessing wrong would corrupt the tree.
  return `git checkout ${commit.slice(0, 12)} -- ${file.path}`;
}

function classifyFile(
  receipt: SWDReceipt,
  file: ReceiptFileResult,
  verification: ReceiptFileVerification | undefined,
  force: boolean,
  workspace: WorkspaceContext,
): UndoPlanItem {
  const base = { path: file.path, originalOperation: file.operation };

  // Only verified mutations are candidates for reversal.
  if (
    !receipt.swd.success ||
    receipt.swd.rolledBack ||
    file.operation === 'READ' ||
    file.status !== 'verified' ||
    !verifyReceiptIntegrity(receipt) ||
    !verification ||
    verification.status === 'unknown'
  ) {
    return {
      ...base,
      classification: 'skip-not-applied',
      reason: `Original action was not a verified mutation (status: ${file.status}).`,
    };
  }

  if (['MODIFY', 'PATCH', 'DELETE'].includes(file.operation)) {
    if (verification.status !== 'ok')
      return { ...base, classification: 'skip-drifted', reason: 'Working tree differs from the verified state.' };
    const priorHash = file.before?.sha256;
    const commit = receipt.git?.commit;
    if (
      priorHash &&
      file.before?.exists &&
      file.before.path === file.path &&
      findUndoContent(workspace, file.path, priorHash, commit) !== undefined
    ) {
      return {
        ...base,
        priorHash,
        commit,
        classification: 'restore-content',
        reason: 'Prior content matches the original SHA-256.',
        reversal: {
          operation: file.operation === 'DELETE' ? 'CREATE' : 'MODIFY',
          path: file.path,
          intent: 'MUTATE',
          beforeHash: file.after?.sha256,
          description: 'Restore verified prior content',
        },
      };
    }
    return {
      ...base,
      classification: 'skip-no-content',
      reason: 'No matching prior text available from Git or local undo storage.',
      gitHint: gitRestoreHint(receipt, file),
    };
  }

  // CREATE → reverse by deleting the created file, but only if the tree still
  // matches what the receipt produced (drift gate), unless force is set.
  if (file.operation === 'CREATE') {
    const status = verification?.status;

    if (status === 'missing' && !force) {
      return {
        ...base,
        classification: 'skip-already-absent',
        reason: 'The created file is already gone — nothing to undo.',
      };
    }

    if (status === 'drifted' && !force) {
      return {
        ...base,
        classification: 'skip-drifted',
        reason:
          'The created file has changed since this receipt. Refusing to delete newer work (use --force to override).',
      };
    }

    return {
      ...base,
      classification: 'reverse-delete',
      reason:
        status === 'ok'
          ? 'Created file is unchanged since the receipt; safe to remove.'
          : 'Reversing CREATE under --force (working tree differs from the receipt).',
      reversal: {
        path: file.path,
        operation: 'DELETE',
        beforeHash: verification.actual?.sha256,
        intent: 'MUTATE',
        description: `Undo CREATE from receipt ${receipt.id}`,
      },
    };
  }

  return {
    ...base,
    classification: 'skip-not-applied',
    reason: `Unsupported operation for undo: ${file.operation}.`,
  };
}

/**
 * Build a reversal plan for a receipt without touching the filesystem.
 * Pure aside from reading current file state via verifyReceipt (read-only).
 */
export function planUndo(
  receipt: SWDReceipt,
  options: { force?: boolean; workspace?: WorkspaceInput } = {},
): UndoPlan {
  const workspace = resolveWorkspace(options.workspace);
  const force = options.force === true;
  const integrityOk = verifyReceiptIntegrity(receipt);
  const verification = verifyReceipt(receipt, workspace.rootDir);

  const items = receipt.files.map((file) =>
    classifyFile(receipt, file, verificationFor(file.path, verification.files), force, workspace),
  );

  return {
    receiptId: receipt.id,
    integrityOk,
    rolledBack: receipt.swd.rolledBack,
    items,
    reversible: items.filter((item) => item.reversal !== undefined),
  };
}

/**
 * Execute a reversal plan. When `apply` is false this is a no-op preview that
 * still reports what policy would block. Reversal actions are routed through
 * the standard security policy review and SWDEngine, and on apply a new
 * receipt is written so the undo is itself auditable.
 *
 * DELETE reversals are classified as `confirm` risk by the security policy;
 * passing `apply: true` is the operator's explicit confirmation (the CLI gates
 * this behind `--yes`). Sensitive-file blocks can never be overridden here.
 */
export async function executeUndo(
  plan: UndoPlan,
  options: { apply?: boolean; workspace?: WorkspaceInput } = {},
): Promise<UndoExecution> {
  const workspace = resolveWorkspace(options.workspace);
  const apply = options.apply === true;
  const refusal = (reason: string): UndoExecution => ({
    applied: false,
    ok: false,
    blocked: [],
    errors: [reason],
  });
  if (!plan.integrityOk || plan.rolledBack) return refusal('Receipt is invalid or already rolled back.');
  if (
    apply &&
    plan.items.some((i) => i.classification.startsWith('skip-') && i.classification !== 'skip-not-applied')
  ) {
    return refusal('Incomplete reversal refused. Review skipped files before restoring manually.');
  }
  const reversalActions: FileAction[] = [];
  for (const item of plan.reversible) {
    if (!item.reversal) continue;
    const action = { ...item.reversal };
    if (item.classification === 'restore-content') {
      const prior = findUndoContent(workspace, item.path, item.priorHash ?? '', item.commit);
      if (prior === undefined) return refusal('Prior content is unavailable: ' + item.path);
      action.content = prior;
    }
    reversalActions.push(action);
  }

  const review = reviewActions(reversalActions, workspace.rootDir);
  const blocked = review.blocked.map(
    ({ action, verdict }: { action: FileAction; verdict: ActionRiskVerdict }) => ({
      path: action.path,
      operation: action.operation,
      reason: verdict.reason,
    }),
  );

  // `confirm`-class actions (e.g. DELETE) are permitted because an explicit
  // apply IS the human confirmation; blocked (sensitive) actions never run.
  const runnable = [
    ...review.approved,
    ...review.needsConfirmation.map(({ action }: { action: FileAction }) => action),
  ];

  if (!apply || blocked.length > 0 || runnable.length === 0) {
    return {
      applied: false,
      ok: !apply && blocked.length === 0,
      blocked,
      errors: [],
    };
  }

  assertReceiptStoreReady(workspace.rootDir);
  const engine = new SWDEngine({
    rootDir: workspace.rootDir,
    dryRun: false,
    strict: true,
    enableRollback: true,
  });
  const result = await engine.run(runnable);

  const execution: UndoExecution = {
    applied: true,
    ok: result.success && !result.rolledBack && blocked.length === 0,
    blocked,
    result: {
      ...result,
      results: result.results.map((entry) => {
        const { content, ...action } = entry.action;
        return { ...entry, action };
      }),
    },
    errors: result.errors,
  };

  const receipt = createSWDReceipt(
    {
      request: `undo:${plan.receiptId}`,
      summary: `Reverse ${runnable.length} change(s) from receipt ${plan.receiptId}`,
      result,
      git: gitContext(workspace.rootDir),
    },
    workspace.rootDir,
  );
  execution.receipt = {
    id: receipt.id,
    path: saveSWDReceipt(receipt, false, workspace.rootDir),
  };

  return execution;
}

/** Convenience: plan + execute in one call. */
export async function undoReceipt(
  receipt: SWDReceipt,
  options: { apply?: boolean; force?: boolean; workspace?: WorkspaceInput } = {},
): Promise<UndoOutcome> {
  const workspace = resolveWorkspace(options.workspace);
  const plan = planUndo(receipt, { force: options.force, workspace });
  const execution = await executeUndo(plan, { apply: options.apply, workspace });
  return { plan, execution };
}
