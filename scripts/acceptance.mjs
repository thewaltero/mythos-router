// Exercise the built CLI on disk. No network, model, or existing checkout required.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'mythos acceptance '));
const repo = join(root, 'project');
mkdirSync(repo);
const env = {
  ...process.env,
  HOME: root,
  USERPROFILE: root,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'local@example.org',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'local@example.org',
};
for (const key of Object.keys(env))
  if (/^(MYTHOS_|GIT_(INDEX_FILE|DIR|WORK_TREE)|.*_API_KEY)/.test(key)) delete env[key];
const git = (...args) => execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' });
const put = (p, v) => writeFileSync(join(repo, p), v);
const get = (p) => readFileSync(join(repo, p), 'utf8');
const exists = (p) => existsSync(join(repo, p));
const hash = (text) => createHash('sha256').update(text).digest('hex');
const scenarios = [];
function run(label, code, args, input) {
  const r = spawnSync(process.execPath, [cli, ...args, '--json'], {
    encoding: 'utf8',
    cwd: repo,
    env,
    input: input && JSON.stringify(input),
    timeout: 30000,
  });
  if (r.error) throw r.error;
  assert.equal(r.status, code, label + ' ' + r.stdout + ' ' + r.stderr);
  const output = JSON.parse(r.stdout);
  scenarios.push(label);
  return output;
}
const command = 'node check.cjs';
const a = (path, operation, content) => ({ path, operation, content, description: 'fixture' });
const change = (v) => a('value.txt', 'MODIFY', v);
const apply = (label, code, actions, ...flags) =>
  run(label, code, ['swd', 'apply', '--stdin', ...flags], { actions });
const receipts = (label, code, ...args) => run(label, code, ['receipts', ...args]);
const undo = (label, code = 0) => receipts(label, code, 'undo', 'latest', '--yes');
try {
  git('init', '-q');
  put('value.txt', 'old');
  put('check.cjs', "require('node:assert').equal(require('node:fs').readFileSync('value.txt','utf8'),'six')");
  git('add', 'value.txt', 'check.cjs');
  git('commit', '-qm', 'initial');
  const preview = apply('dry run', 0, [change('five')], '--dry-run', '--save-undo');
  assert.equal(preview.result.results[0].status, 'planned');
  assert.equal(get('value.txt'), 'old');
  assert(!exists('.mythos'));
  apply('missing target preview', 1, [a('missing.txt', 'MODIFY', 'x')], '--dry-run');
  apply('duplicate creation preview', 1, [a('value.txt', 'CREATE', 'x')], '--dry-run');
  apply('missing required check', 1, [change('five')], '--require-check');
  apply('missing policy checks', 1, [change('five')], '--run-checks');
  apply('read-only request', 1, [a('value.txt', 'READ')], '--require-edit');
  run('contract output missing', 1, ['swd', 'apply', '--stdin'], {
    actions: [change('five')],
    contract: { expectedOutputs: ['other.txt'] },
  });
  run('read cannot satisfy output', 1, ['swd', 'apply', '--stdin'], {
    actions: [a('value.txt', 'READ')],
    contract: { expectedOutputs: ['value.txt'] },
  });
  apply('stale base', 1, [{ ...change('five'), beforeHash: hash('mismatch') }]);
  apply('wrong behavior rejected', 1, [change('five')], '--check', command);
  assert.equal(get('value.txt'), 'old');
  const good = apply(
    'correct behavior accepted',
    0,
    [change('six')],
    '--check',
    command,
    '--require-check',
    '--require-edit',
  );
  assert.equal(good.outcome, 'checked');
  assert.equal(get('value.txt'), 'six');
  const first = receipts('check evidence', 0, 'show', 'latest');
  assert.equal(first.checks[0].passed, true);
  receipts('verify after apply', 0, 'verify');
  const gitPreview = receipts('preview Git undo', 0, 'undo', 'latest');
  assert.equal(gitPreview.reversible.length, 1);
  assert.equal(get('value.txt'), 'six');
  const restored = undo('restore Git blob');
  assert.equal(restored.restored, 1);
  assert.equal(get('value.txt'), 'old');
  assert.equal(restored.execution.result.results[0].action.content, undefined);
  receipts('chain after undo', 0, 'chain');
  receipts('current after undo', 0, 'current');
  receipts('original historical snapshot', 1, 'verify', first.id);
  receipts('all historical snapshots', 1, 'history');
  put('local.txt', 'unsaved value');
  const patch = { ...a('local.txt', 'PATCH'), old: 'unsaved', new: 'reviewed' };
  apply('save uncommitted text', 0, [patch], '--save-undo');
  assert.equal(get('local.txt'), 'reviewed value');
  assert(!JSON.stringify(undo('restore uncommitted patch')).includes('unsaved value'));
  assert.equal(get('local.txt'), 'unsaved value');
  apply('delete with prior copy', 0, [a('local.txt', 'DELETE')], '--save-undo', '--allow-risky');
  assert(!exists('local.txt'));
  undo('restore deleted file');
  assert.equal(get('local.txt'), 'unsaved value');
  apply('two new files', 0, [a('a.txt', 'CREATE', 'a'), a('b.txt', 'CREATE', 'b')]);
  put('a.txt', 'newer edit');
  undo('refuse partial undo', 1);
  assert(exists('b.txt'));
  receipts('detect workspace drift', 1, 'current');
  receipts('separate chain integrity', 0, 'chain');
  put('a.txt', 'a');
  undo('reverse creations');
  assert(!exists('a.txt') && !exists('b.txt'));
  apply('batch rollback', 1, [a('sibling.txt', 'CREATE', 'sibling'), change('old')]);
  assert(!exists('sibling.txt'));
  put('local.txt', 'distinct unsaved value');
  apply('new untracked edit without storage', 0, [a('local.txt', 'MODIFY', 'final')]);
  undo('refuse unavailable preimage', 1);
  assert.equal(get('local.txt'), 'final');
  receipts('final effective state', 0, 'verify');
  run('health check', 0, ['doctor']);
  console.log(JSON.stringify({ ok: true, passed: scenarios.length, scenarios }, null, 2));
} catch (error) {
  console.error('Completed scenarios', scenarios.length, scenarios.at(-1));
  throw error;
} finally {
  rmSync(root, { recursive: true, force: true });
}
