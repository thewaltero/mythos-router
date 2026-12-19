import {
  getReceiptsDir,
  listReceipts,
  readReceipt,
  verifyReceipt,
  verifyReceiptChain, verifyReceiptState,
  type ReceiptSummary,
  type SWDReceipt,
} from '../receipts.js';
import { planUndo, executeUndo, type UndoPlan, type UndoExecution } from '../receipt-undo.js';
import { formatReceiptMarkdown } from '../receipt-markdown.js';
import { c, error, heading, hr, info, success, theme, warn } from '../utils.js';
import { resolveWorkspace } from '../workspace.js';

interface ReceiptsOptions {
  limit?: string;
  json?: boolean;
  format?: string;
  markdown?: boolean;
  pr?: boolean;
  yes?: boolean;
  force?: boolean;
}

export async function receiptsCommand(
  action?: string,
  target?: string,
  options: ReceiptsOptions = {},
): Promise<void> {
  const workspace = resolveWorkspace();
  const normalizedAction = (action ?? 'list').toLowerCase();
  if (options.format && options.format !== 'json' && options.format !== 'markdown') {
    error('Receipt format must be json or markdown.');
    process.exitCode = 1;
    return;
  }

  if (normalizedAction === 'list') {
    printReceiptList(parseLimit(options.limit), wantsJson(options), workspace.rootDir);
    return;
  }

  if (normalizedAction === 'latest') {
    printReceipt('latest', options, workspace.rootDir);
    return;
  }

  if (normalizedAction === 'show') {
    printReceipt(target ?? 'latest', options, workspace.rootDir);
    return;
  }

  if (normalizedAction === 'history') {
    verifyAllReceipts(wantsJson(options), workspace.rootDir);
    return;
  }
  if (normalizedAction === 'current' || normalizedAction === 'chain' || (normalizedAction === 'verify' && !target)) {
    const report = verifyReceiptState(workspace.rootDir, normalizedAction === 'chain');
    if (!report.ok) process.exitCode = 1;
    if (wantsJson(options)) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(heading('Receipt ' + (normalizedAction === 'chain' ? 'history integrity' : 'current state')));
      console.log(report.count + ' receipts, ' + report.files.length + ' current paths');
      for (const file of report.files) console.log(file.status + '  ' + file.path);
      for (const message of report.errors) error(message);
      if (report.ok) success('Verification passed.');
      else error('Verification failed.');
    }
    return;
  }
  if (normalizedAction === 'verify' && target) {
    printReceiptVerification(target, wantsJson(options), workspace.rootDir);
    return;
  }

  if (normalizedAction === 'undo') {
    await runReceiptUndo(target ?? 'latest', options, workspace.rootDir);
    return;
  }

  process.exitCode = 1;
  warn(`Unknown receipts action: ${normalizedAction}`);
  info('Usage: mythos receipts | mythos receipts show latest [--markdown|--format markdown] | mythos receipts verify latest | mythos receipts undo latest [--yes]');
}

function printReceiptList(limit: number, asJson: boolean | undefined, rootDir: string): void {
  const receipts = listReceipts(limit, rootDir);

  if (asJson) {
    console.log(JSON.stringify(receipts, null, 2));
    return;
  }

  console.log(heading('SWD Receipts'));
  if (receipts.length === 0) {
    info('No SWD receipts found yet.');
    return;
  }

  for (const receipt of receipts) {
    const status = formatStatus(receipt);
    const provider = receipt.provider ? `${receipt.provider}/${receipt.model ?? 'unknown'}` : 'unknown';
    console.log(
      `  ${status} ${c.bold}${receipt.id}${c.reset} ${theme.muted}${formatDate(receipt.timestamp)}${c.reset} ` +
      `${theme.info}${receipt.fileCount}${theme.muted} file(s)${c.reset}`,
    );
    console.log(`     ${c.dim}${receipt.summary}${c.reset}`);
    console.log(`     ${c.dim}provider: ${provider} | branch: ${receipt.branch ?? 'none'}${c.reset}`);
    if (receipt.skills && receipt.skills.length > 0) {
      console.log(`     ${c.dim}skills: ${receipt.skills.join(', ')}${c.reset}`);
    }
  }
}

function printReceipt(target: string, options: ReceiptsOptions, rootDir: string): void {
  const receipt = readReceipt(target, rootDir);
  if (!receipt) {
    process.exitCode = 1;
    error(`Receipt not found: ${target}`);
    return;
  }

  if (wantsJson(options)) {
    console.log(JSON.stringify(receipt, null, 2));
    return;
  }

  if (wantsMarkdown(options)) {
    console.log(formatReceiptMarkdown(receipt));
    return;
  }

  console.log(heading(`SWD Receipt ${receipt.id}`));
  printReceiptHeader(receipt);
  console.log(hr());
  console.log(`${c.bold}Files${c.reset}`);

  for (const file of receipt.files) {
    const icon = file.status === 'verified' || file.status === 'noop'
      ? `${theme.success}OK${c.reset}`
      : `${theme.warning}${file.status.toUpperCase()}${c.reset}`;
    const expectedHash = file.expected?.sha256 ? file.expected.sha256.slice(0, 12) : 'none';
    console.log(`  ${icon} ${c.cyan}${file.operation}${c.reset} ${file.path}`);
    console.log(`     ${c.dim}${file.detail}${c.reset}`);
    console.log(`     ${c.dim}expected: ${file.expectedSource} ${expectedHash}${c.reset}`);
  }
}

function printReceiptVerification(target: string, asJson: boolean | undefined, rootDir: string): boolean {
  const receipt = readReceipt(target, rootDir);
  if (!receipt) {
    process.exitCode = 1;
    error(`Receipt not found: ${target}`);
    return false;
  }

  const verification = verifyReceipt(receipt, rootDir);
  const integrityOk = verification.integrityOk;
  const passed = verification.ok && integrityOk;
  // Fail closed: a verify that can't fail a script is worthless for CI.
  if (!passed) process.exitCode = 1;

  if (asJson) {
    console.log(JSON.stringify({ ...verification, integrityOk }, null, 2));
    return passed;
  }

  console.log(heading(`Verify Receipt ${receipt.id}`));
  printReceiptHeader(receipt);
  console.log(hr());

  if (integrityOk) {
    success('Receipt integrity hash matches.');
  } else {
    warn('Receipt integrity hash does not match. The receipt file may have been edited.');
  }

  for (const file of verification.files) {
    if (file.status === 'ok') {
      success(`${file.path} - ${file.detail}`);
    } else if (file.status === 'unknown') {
      warn(`${file.path} - ${file.detail}`);
    } else {
      error(`${file.path} - ${file.detail}`);
    }
  }

  console.log();
  if (passed) {
    success('Receipt verification passed.');
  } else {
    warn('Receipt verification found drift or integrity issues.');
  }
  return passed;
}

function verifyAllReceipts(asJson: boolean | undefined, rootDir: string): void {
  const receipts = listReceipts(Number.MAX_SAFE_INTEGER, rootDir);

  if (receipts.length === 0) {
    if (asJson) {
      console.log(JSON.stringify({ count: 0, ok: true, receipts: [] }, null, 2));
    } else {
      info('No SWD receipts found to verify.');
    }
    return;
  }

  if (asJson) {
    const results = receipts.map((summary) => {
      const receipt = readReceipt(summary.id, rootDir);
      if (!receipt) {
        return { id: summary.id, ok: false, integrityOk: false, error: 'unreadable' };
      }
      const verification = verifyReceipt(receipt, rootDir);
      const integrityOk = verification.integrityOk;
      return { id: receipt.id, ok: verification.ok, integrityOk, files: verification.files };
    });
    const chain = verifyReceiptChain(getReceiptsDir(rootDir));
    const allOk = results.every((r) => r.ok && r.integrityOk) && chain.ok;
    if (!allOk) process.exitCode = 1;
    console.log(JSON.stringify({ count: results.length, ok: allOk, chain, receipts: results }, null, 2));
    return;
  }

  console.log(heading(`Verify ${receipts.length} receipt(s)`));
  let failed = 0;
  for (const summary of receipts) {
    const passed = printReceiptVerification(summary.id, false, rootDir);
    if (!passed) failed += 1;
    console.log(hr());
  }

  // Chain-level verification: catches local gaps, forks, duplicates, and broken links that
  // per-receipt integrity alone cannot.
  const chain = verifyReceiptChain(getReceiptsDir(rootDir));
  if (chain.present) {
    if (chain.ok) {
      success(`Receipt chain intact (${chain.length} linked receipt(s)).`);
    } else {
      error(`Receipt chain BROKEN: ${chain.reason}`);
      process.exitCode = 1;
    }
  }

  if (failed === 0 && (!chain.present || chain.ok)) {
    success(`All ${receipts.length} receipt(s) verified.`);
  } else {
    error(`${failed} of ${receipts.length} receipt(s) failed verification.`);
  }
}

async function runReceiptUndo(target: string, options: ReceiptsOptions, rootDir: string): Promise<void> {
  const receipt = readReceipt(target, rootDir);
  if (!receipt) {
    process.exitCode = 1;
    error(`Receipt not found: ${target}`);
    return;
  }

  const apply = options.yes === true;
  const force = options.force === true;
  const plan = planUndo(receipt, { force, workspace: rootDir });

  if (!plan.integrityOk) {
    if (wantsJson(options)) {
      console.log(JSON.stringify({ receiptId: plan.receiptId, integrityOk: false, applied: false }, null, 2));
    } else {
      error(`Receipt integrity hash does not match for ${plan.receiptId}. The receipt may have been edited.`);
      info('Refusing to undo a tampered receipt.');
    }
    process.exitCode = 1;
    return;
  }

  if (plan.rolledBack && !force && !wantsJson(options)) {
    warn(`Receipt ${plan.receiptId} was already rolled back; there is likely nothing to undo.`);
  }

  const execution = await executeUndo(plan, { apply, workspace: rootDir });

  if (wantsJson(options)) {
    console.log(JSON.stringify({ ...plan, execution, ok: execution.ok,
      restored: execution.applied && execution.ok ? plan.reversible.length : 0,
      skipped: plan.items.length - plan.reversible.length, blocked: execution.blocked.length }, null, 2));
    process.exitCode = !execution.ok ? 1 : 0;
    return;
  }

  printUndoPlan(plan, execution, apply);
  process.exitCode = !execution.ok ? 1 : 0;
}

function printUndoPlan(plan: UndoPlan, execution: UndoExecution, applied: boolean): void {
  console.log(heading(`Undo Receipt ${plan.receiptId}`));


  for (const item of plan.items) {
    if (item.classification === 'restore-content') {
      console.log('  RESTORE ' + item.path);
    } else if (item.classification === 'reverse-delete') {
      console.log(`  ${theme.success}REVERSE${c.reset} ${c.cyan}delete${c.reset} ${item.path}`);
      console.log(`     ${c.dim}${item.reason}${c.reset}`);
    } else {
      console.log(`  ${theme.warning}SKIP${c.reset} ${c.cyan}${item.originalOperation}${c.reset} ${item.path}`);
      console.log(`     ${c.dim}${item.reason}${c.reset}`);
      if (item.gitHint) {
        console.log(`     ${c.dim}restore manually: ${item.gitHint}${c.reset}`);
      }
    }
  }

  for (const b of execution.blocked) {
    console.log(`  ${theme.error}BLOCKED${c.reset} ${c.cyan}${b.operation}${c.reset} ${b.path}`);
    console.log(`     ${c.dim}${b.reason}${c.reset}`);
  }

  console.log(hr());

  if (!execution.ok && !execution.applied) {
    for (const message of execution.errors) error(message);
    error('No files were restored.');
    return;
  }
  if (plan.reversible.length === 0) {
    info('Nothing in this receipt can be auto-reversed.');
    return;
  }

  if (!applied) {
    info(`${plan.reversible.length} change(s) can be reversed. This was a preview — re-run with --yes to apply.`);
    return;
  }

  if (execution.ok) {
    success(`Reversed ${plan.reversible.length} change(s).`);
    if (execution.receipt) {
      console.log(`  ${c.dim}Undo receipt: ${execution.receipt.id}${c.reset}`);
    }
  } else {
    warn('Undo completed with issues.');
    for (const err of execution.errors) {
      error(err);
    }
  }
}

function printReceiptHeader(receipt: SWDReceipt): void {
  const provider = receipt.provider
    ? `${receipt.provider.providerId}/${receipt.provider.modelId}`
    : 'unknown';
  const tokens = receipt.usage
    ? `${receipt.usage.totalTokens.toLocaleString()} tokens`
    : 'unknown';
  const cost = receipt.budget
    ? `~$${receipt.budget.estimatedCostUSD.toFixed(4)} session`
    : 'unknown';

  console.log(`  ${c.dim}Time:${c.reset}     ${formatDate(receipt.timestamp)}`);
  console.log(`  ${c.dim}Status:${c.reset}   ${receipt.test && !receipt.test.passed ? theme.warning + 'test failed' : receipt.swd.success ? theme.success + 'verified' : theme.warning + 'issues'}${c.reset}${formatReceiptRollbackSuffix(receipt)}`);
  console.log(`  ${c.dim}Summary:${c.reset}  ${receipt.summary}`);
  console.log(`  ${c.dim}Provider:${c.reset} ${provider}`);
  console.log(`  ${c.dim}Usage:${c.reset}    ${tokens} | ${cost}`);
  console.log(`  ${c.dim}Git:${c.reset}      ${receipt.git?.branch ?? 'none'} @ ${receipt.git?.commit?.slice(0, 12) ?? 'none'}`);
  if (receipt.skills && receipt.skills.length > 0) {
    const skills = receipt.skills.map((skill) => `${skill.id}@${skill.version} (${skill.source})`).join(', ');
    console.log(`  ${c.dim}Skills:${c.reset}   ${skills}`);
  }
  if (receipt.swd.recoveryRequired) {
    console.log(`  ${c.dim}Recovery:${c.reset} ${theme.warning}manual recovery required${c.reset}`);
  }
  for (const check of receipt.checks ?? []) console.log('  Check:    ' + check.name + (check.passed ? ' passed' : ' failed'));
  for (const call of receipt.attempts ?? []) console.log('  Call:     ' + call.phase + ' · ' + call.provider + '/' + call.model + ' · ' + (call.inputTokens + call.outputTokens) + ' tokens');
  if (receipt.test) {
    console.log(`  ${c.dim}Test:${c.reset}     ${receipt.test.command} -> ${receipt.test.status}`);
  }
}

function formatReceiptRollbackSuffix(receipt: SWDReceipt): string {
  switch (receipt.swd.rollbackStatus) {
    case 'complete': return ` ${theme.warning}(rollback complete)${c.reset}`;
    case 'partial': return ` ${theme.error}(rollback partial)${c.reset}`;
    case 'failed': return ` ${theme.error}(rollback failed)${c.reset}`;
    case 'disabled': return ` ${theme.warning}(rollback disabled)${c.reset}`;
    default: return receipt.swd.rolledBack ? ` ${theme.warning}(rolled back)${c.reset}` : '';
  }
}

function formatStatus(receipt: ReceiptSummary): string {
  if (receipt.rollbackStatus === 'partial' || receipt.rollbackStatus === 'failed') {
    return `${theme.error}RECOVERY${c.reset}`;
  }
  if (receipt.rollbackStatus === 'disabled') return `${theme.warning}UNRECOVERED${c.reset}`;
  if (receipt.rollbackStatus === 'complete' || receipt.rolledBack) return `${theme.warning}ROLLBACK${c.reset}`;
  return receipt.success ? `${theme.success}VERIFIED${c.reset}` : `${theme.warning}ISSUES${c.reset}`;
}

function wantsJson(options: ReceiptsOptions): boolean {
  return options.json === true || options.format === 'json';
}

function wantsMarkdown(options: ReceiptsOptions): boolean {
  return options.markdown === true || options.pr === true || options.format === 'markdown';
}

function formatDate(timestamp: string): string {
  return timestamp.replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

function parseLimit(raw?: string): number {
  const parsed = parseInt(raw ?? '10', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 10;
  return Math.min(parsed, 100);
}
