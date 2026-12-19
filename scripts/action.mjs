import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

// Run the code from the selected action revision. Never install the reviewed project's dependencies.
const source = fileURLToPath(new URL('../', import.meta.url));
const build = mkdtempSync(join(tmpdir(), 'mythos-action-'));
const args = ['verify', '--ci'];
if (process.env.MYTHOS_STRICT === 'true') args.push('--strict');
if (process.env.MYTHOS_JSON === 'true') args.push('--json');
if (process.env.MYTHOS_BASE) args.push('--base', process.env.MYTHOS_BASE);

try {
  for (const name of ['package.json', 'package-lock.json', 'tsconfig.json', 'src']) {
    cpSync(join(source, name), join(build, name), { recursive: true });
  }
  const install = ['ci', '--ignore-scripts', '--no-fund', '--no-audit', '--loglevel=error'];
  const opts = { cwd: build, stdio: ['ignore', 'pipe', 'inherit'] };
  if (process.platform === 'win32') {
    execFileSync('cmd.exe', ['/d', '/c', 'npm.cmd', ...install], opts);
  } else execFileSync('npm', install, opts);
  execFileSync(process.execPath, [join(build, 'node_modules', 'typescript', 'bin', 'tsc')], {
    cwd: build,
    stdio: 'inherit',
  });
  execFileSync(process.execPath, [join(build, 'dist', 'cli.js'), ...args], { stdio: 'inherit' });
} catch (error) {
  console.error('Mythos action failed. Check the build output and verification report.');
  process.exitCode = error.status || 1;
} finally {
  rmSync(build, { recursive: true, force: true });
}
