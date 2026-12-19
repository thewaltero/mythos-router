import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyExternalAgentActions } from './swd.js';
import { verifyReceiptState } from '../receipts.js';

/** Self-contained example using only the public model-free apply path. */
export async function demoCommand(options: { json?: boolean } = {}): Promise<void> {
  const workspace = mkdtempSync(join(tmpdir(), 'mythos-demo-'));
  const filename = join(workspace, 'price.cjs');
  const source = (op: string) => 'module.exports = (price, discount) => price ' + op + ' discount;\n';
  const original = 'module.exports = price => price;\n';
  const check = "const price = require('./price.cjs'); require('node:assert/strict').equal(price(100, 25),75);";
  try {
    writeFileSync(filename, original);
    writeFileSync(join(workspace, 'check.cjs'), check);
    const attempt = (operator: string) =>
      applyExternalAgentActions({
        workspace,
        agentId: 'demo',
        rawInput: JSON.stringify({
          contract: { allowedPaths: ['price.cjs'], expectedOutputs: ['price.cjs'] },
          actions: [
            {
              path: 'price.cjs',
              operation: 'MODIFY',
              description: 'Subtract a discount',
              content: source(operator),
            },
          ],
        }),
        requireCheck: true,
        requireEdit: true,
        checks: [{ name: 'discount', command: 'node check.cjs' }],
      });
    const first = await attempt('+');
    const unchanged = readFileSync(filename, 'utf8') === original;
    const second = await attempt('-');
    const state = verifyReceiptState(workspace);
    const ok =
      first.sandbox?.checks[0]?.passed === false &&
      !first.ok &&
      unchanged &&
      second.ok &&
      second.outcome === 'checked' &&
      readFileSync(filename, 'utf8') === source('-') &&
      state.ok &&
      state.count === 1 &&
      state.chain.length === 1;
    const report = {
      ok,
      rejected: first.outcome,
      unchanged,
      accepted: second.outcome,
      receipts: state.count,
      verified: state.ok,
    };
    if (options.json) console.log(JSON.stringify(report));
    else if (ok)
      console.log(
        [
          'Mythos Router  /  Discount calculator',
          'Expected price after a 25 discount on 100: 75',
          '',
          '1  REJECTED   price + discount returned 125. Original file preserved.',
          '2  APPLIED    price - discount returned 75. Check passed in a temporary copy.',
          '3  VERIFIED   File hash and receipt chain match.',
          '',
          'The demo used a temporary project and made no model calls.',
        ].join('\n'),
      );
    else console.error('Demo failed. Check that Node.js is on PATH.', report);
    if (!ok) process.exitCode = 1;
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}
