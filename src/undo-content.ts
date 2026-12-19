import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { PathJail } from './path-jail.js';
import { atomicWriteTextInJail, readRegularTextFileNoFollow } from './safe-file-io.js';
import type { WorkspaceContext } from './workspace.js';
import type { FileAction, FileSnapshot } from './swd.js';

const max = 200_000;
const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
function location(workspace: WorkspaceContext, path: string, hash: string): string {
  return [
    '.mythos-router',
    'undo',
    workspace.projectId,
    digest(path.replaceAll('\\', '/').replace(/^\.\//, '')),
    hash,
  ].join('/');
}

// Only the CLI operator may opt in. Never persist data inside an agent's project.
export function saveUndoContent(workspace: WorkspaceContext) {
  return (action: FileAction, before: FileSnapshot): void => {
    if (!before.exists || action.operation === 'READ') return;
    if (
      !before.content ||
      before.size > max ||
      before.content.includes(0) ||
      digest(before.content.toString('utf8')) !== before.hash
    ) {
      throw new Error('Undo storage requires UTF-8 text up to 200000 bytes: ' + action.path);
    }
    const jail = new PathJail(workspace.homeDir);
    const key = location(workspace, action.path, before.hash);
    const dest = jail.resolve(key);
    if (dest.startsWith(workspace.rootDir + '/') || dest.startsWith(workspace.rootDir + '\\')) {
      throw new Error('The undo directory must be outside the project.');
    }
    jail.ensureParentDirectories(key);
    if (existsSync(dest)) {
      if (digest(readRegularTextFileNoFollow(dest, max)) !== before.hash) throw new Error('Invalid undo snapshot');
      return;
    }
    atomicWriteTextInJail(jail, key, before.content.toString('utf8'), { createOnly: true, defaultMode: 0o600 });
  };
}

export function findUndoContent(
  workspace: WorkspaceContext,
  path: string,
  hash: string,
  commit?: string,
): string | undefined {
  if (!/^[0-9a-f]{64}$/.test(hash)) return;
  try {
    const file = new PathJail(workspace.homeDir).resolve(location(workspace, path, hash));
    const text = readRegularTextFileNoFollow(file, max);
    if (digest(text) === hash) return text;
  } catch {
    /* Optional local content is absent or unreadable. Try Git. */
  }
  if (!commit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return;
  try {
    const bytes = execFileSync('git', ['cat-file', 'blob', commit + ':./' + path], {
      cwd: workspace.rootDir,
      maxBuffer: max,
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    });
    const text = bytes.toString('utf8');
    if (!bytes.includes(0) && bytes.length <= max && digest(text) === hash) return text;
  } catch {
    /* Untracked, unavailable, or oversized. Never guess a revision. */
  }
}
