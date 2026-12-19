import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const npm = process.env.npm_execpath;
if (!npm) throw new Error('Use npm run test:package to run this test.');
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const temporary = mkdtempSync(join(tmpdir(), 'mythos-package-smoke-'));
let tarballPath;

try {
  const packed = JSON.parse(
    execFileSync(process.execPath, [npm, 'pack', '--pack-destination', temporary, '--json', '--ignore-scripts'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    }),
  );
  const filename = packed?.[0]?.filename;
  if (typeof filename !== 'string' || filename.length === 0) {
    throw new Error('npm pack did not return a package filename.');
  }
  tarballPath = join(temporary, filename);

  execFileSync(
    process.execPath,
    [npm, 'install', '--prefix', temporary, '--ignore-scripts', '--no-audit', '--no-fund', tarballPath],
    { stdio: 'inherit' },
  );

  const installedRoot = join(temporary, 'node_modules', 'mythos-router');
  const pkg = JSON.parse(readFileSync(join(installedRoot, 'package.json'), 'utf8'));
  const sdk = await import(pathToFileURL(join(installedRoot, 'dist', 'index.js')).href);
  if (typeof sdk.SWDEngine !== 'function' || typeof sdk.runDoctor !== 'function') {
    throw new Error('Installed SDK is missing required public exports.');
  }

  const fromPackage = (code) =>
    execFileSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: temporary,
      encoding: 'utf8',
    });
  fromPackage(
    "import { verifyReceiptState, applyExternalAgentActions } from 'mythos-router/core'; import { runDoctor, verifyReceiptChain } from 'mythos-router'; import 'mythos-router/mcp';",
  );
  for (const target of Object.values(pkg.exports)) readFileSync(join(installedRoot, target));
  const help = execFileSync(process.execPath, [join(installedRoot, 'dist', 'cli.js'), 'run', '--help'], {
    encoding: 'utf8',
  });
  for (const flag of ['--require-edit', '--inspect', '--check', '--expect', '--tools', '--escalate']) {
    if (!help.includes(flag)) throw new Error('Missing installed flag ' + flag);
  }
  execFileSync(
    process.execPath,
    [join(installedRoot, 'examples', 'verified-writes', 'agent-hallucination-demo.mjs')],
    { cwd: temporary },
  );
  const demo = JSON.parse(
    execFileSync(process.execPath, [join(installedRoot, 'dist', 'cli.js'), 'demo', '--json'], {
      encoding: 'utf8',
      cwd: temporary,
    }),
  );
  if (!demo.ok) throw new Error('Installed demo failed');
  const cliOutput = execFileSync(process.execPath, [join(installedRoot, 'dist', 'cli.js'), '--version'], {
    encoding: 'utf8',
  }).trim();
  if (cliOutput !== pkg.version) {
    throw new Error(`Installed CLI reported ${cliOutput || '<empty>'}; expected ${pkg.version}.`);
  }

  console.log(`Package smoke passed for mythos-router@${pkg.version}.`);
} finally {
  if (tarballPath) rmSync(tarballPath, { force: true });
  rmSync(temporary, { recursive: true, force: true });
}
