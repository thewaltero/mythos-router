import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { PathJail } from './path-jail.js';
import { readRegularTextFileNoFollow } from './safe-file-io.js';
import { classifyActionRisk } from './security-policy.js';
import { loadProjectPolicy } from './project-policy.js';
import { isSafeRelativePathShape } from './path-safety.js';
import { redactReceiptSecrets } from './receipts.js';
import { isIgnored, readIgnoreRules, isSensitivePath } from './sandbox-files.js';
import type { ToolDefinition, UnifiedToolCall } from './providers/types.js';

export const INSPECT_TOOL: ToolDefinition = {
  name: 'inspect_project',
  description:
    'List tracked source paths, search for literal text, or read a file. Use paths from list, relative to project root. Inspect separately before write_files.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      operation: { type: 'string', enum: ['list', 'search', 'read'] },
      path: { type: 'string' },
      query: { type: 'string' },
      startLine: { type: 'integer', minimum: 1 },
    },
    required: ['operation'],
  },
};

export class ProjectInspector {
  private jail: PathJail;
  private paths: string[];
  constructor(root: string, scope: string) {
    this.jail = new PathJail(root);
    const dir = scope.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (dir !== '.' && (!isSafeRelativePathShape(dir) || !lstatSync(this.jail.resolve(dir)).isDirectory())) {
      throw new Error('Choose a project directory for --inspect.');
    }
    const rules = readIgnoreRules(this.jail.resolve('.mythosignore'));
    const policy = loadProjectPolicy(root);
    if (policy.errors.length) throw new Error('Cannot inspect with invalid project policy.');
    const tracked = execFileSync('git', ['ls-files', '--cached', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    this.paths = tracked
      .split('\0')
      .filter((path) => {
        if (!path || (dir !== '.' && !path.startsWith(dir + '/'))) return false;
        if (
          !isSafeRelativePathShape(path) ||
          path
            .split('/')
            .some((s) => s.startsWith('.') || ['dist', 'node_modules', 'build', 'coverage'].includes(s))
        )
          return false;
        if (
          !/\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|cs|cpp|c|h|css|scss|vue|svelte|html|md|sql|php|swift|dart|lua|sh|gd|txt)$/i.test(
            path,
          )
        )
          return false;
        if (
          isSensitivePath(path) ||
          isIgnored(path, rules) ||
          /(^|\/)(?:memory\.md|credentials?[.\/]|passwords?[.\/])/i.test(path)
        )
          return false;
        if (classifyActionRisk({ path, operation: 'READ', intent: 'NOOP' }, policy).risk !== 'safe') return false;
        try {
          const stat = lstatSync(this.jail.resolve(path));
          return stat.isFile() && stat.size <= 200_000;
        } catch {
          return false;
        }
      })
      .slice(0, 2000);
  }

  private read(path: string) {
    if (!this.paths.includes(path)) throw new Error('Path unavailable');
    const text = readRegularTextFileNoFollow(this.jail.resolve(path), 200_000);
    if (text.includes('\0')) throw new Error('Binary input');
    return redactReceiptSecrets(text);
  }

  result(call: UnifiedToolCall) {
    const { operation, path, query, startLine } = call.args;
    const base = { toolCallId: call.id, name: call.name };
    try {
      const offset = Number.isSafeInteger(startLine) ? Math.max(0, Number(startLine) - 1) : 0;
      let data: unknown;
      if (operation === 'list') data = { total: this.paths.length, paths: this.paths.slice(offset, offset + 100) };
      else if (operation === 'read' && typeof path === 'string') {
        const lines = this.read(path).split('\n');
        data = {
          path,
          startLine: offset + 1,
          lineCount: lines.length,
          text: lines
            .slice(offset, offset + 160)
            .join('\n')
            .slice(0, 12000),
        };
      } else if (operation === 'search' && typeof query === 'string' && query.length && query.length <= 120) {
        const matches: unknown[] = [];
        for (const file of this.paths.slice(offset, offset + 200)) {
          const lines = this.read(file).split('\n');
          const line = lines.findIndex((s) => s.includes(query));
          if (line >= 0) matches.push({ path: file, line: line + 1, text: lines[line]!.slice(0, 240) });
          if (matches.length >= 25) break;
        }
        data = { matches };
      } else throw new Error('Invalid operation');
      const content = JSON.stringify(data);
      if (content.length > 20000) throw new Error('Too much data');
      return { ...base, content, isError: false };
    } catch {
      return {
        ...base,
        content: 'Inspection unavailable for this request. Use a listed path and a bounded query.',
        isError: true,
      };
    }
  }
}
