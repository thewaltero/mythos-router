import { it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { ChatSession } from '../src/commands/chat.js';
import type { ChatOptions } from '../src/commands/chat-types.js';
import { readReceipt, verifyReceiptState } from '../src/receipts.js';
import { getOrchestrator } from '../src/client.js';
import { ProjectInspector } from '../src/inspect.js';
import type { UnifiedToolCall, StreamOptions, Message } from '../src/providers/types.js';
import { OpenAIProvider } from '../src/providers/openai.js';
import { FILE_ACTION_TOOL } from '../src/providers/tools.js';
import { handleMCPMessage } from '../src/mcp.js';
import { createWorkspaceContext } from '../src/workspace.js';
import { applyExternalAgentActions } from '../src/commands/swd.js';

const noop = () => {};
const ui = {
  startLoading: noop,
  stopLoading: noop,
  updateLoading: noop,
  write: noop,
  log: noop,
  success: noop,
  error: noop,
  warn: noop,
  divider: noop,
};
function project(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'mythos agent '));
  const root = join(temp, 'app');
  mkdirSync(join(root, 'src'), { recursive: true });
  const put = (path: string, data: string) => writeFileSync(join(root, path), data);
  const get = (path: string) => readFileSync(join(root, path), 'utf8');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  put('src/demo.ts', 'original content');
  put('src/hidden.ts', 'ignored');
  put('src/secrets.txt', 'private');
  put('outside.ts', 'outside');
  put('.mythosignore', 'src/hidden.ts\n');
  git('add', '.');
  const workspace = createWorkspaceContext(root, { homeDir: temp });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  return { workspace, root, put, get };
}
const read = (operation: string, options: Record<string, unknown> = {}): UnifiedToolCall => ({
  id: 'read',
  name: 'inspect_project',
  args: { operation, ...options },
});
const action = (content: string, path = 'src/demo.ts') => ({
  path,
  operation: 'MODIFY',
  description: 'update',
  content,
});
const write = (content: string): UnifiedToolCall => ({
  id: 'write',
  name: 'write_files',
  args: { actions: [action(content)] },
});
function session(t: TestContext, opts: ChatOptions, replies: (string | UnifiedToolCall[])[]) {
  const fixture = project(t);
  const original = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'offline';
  t.after(() => {
    if (original === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = original;
  });
  const chat = new ChatSession({ tools: true, provider: 'openai', ...opts }, ui, fixture.workspace);
  const requests: { messages: Message[]; options: StreamOptions }[] = [];
  t.mock.method(
    getOrchestrator(fixture.workspace),
    'streamMessage',
    async (messages: Message[], options: StreamOptions) => {
      const reply = replies[requests.length];
      requests.push({ messages: structuredClone(messages), options });
      assert.notEqual(reply, undefined, 'Unplanned model call');
      return {
        text: typeof reply === 'string' ? reply : '',
        thinking: '',
        toolCalls: Array.isArray(reply) ? reply : [],
        metadata: { providerId: 'offline', modelId: 'fixture', fallbackTriggered: false, incomplete: false },
        usage: { inputTokens: 20, outputTokens: 20, latencyMs: 1 },
      };
    },
  );
  return { ...fixture, chat, requests };
}
it('accepts conversational answers without changing source', async (t) => {
  const { chat, get } = session(t, {}, ['explanation']);
  assert.equal(await chat.processInput('explain'), true);
  assert.equal(get('src/demo.ts'), 'original content');
});
for (const opts of [
  { requireEdit: true },
  { testCmd: 'node check.cjs' },
  { check: 'node check.cjs' },
  { expect: ['src/demo.ts'] },
]) {
  it('rejects prose-only completion under ' + Object.keys(opts)[0], async (t) => {
    const { chat, root } = session(t, opts, ['All done.']);
    assert.equal(await chat.processInput('edit'), false);
    assert(!existsSync(join(root, '.mythos', 'receipts')));
  });
}
it('rejects a wrong target before writing', async (t) => {
  const { chat, get } = session(t, { expect: ['other.ts'] }, [[write('x')]]);
  assert.equal(await chat.processInput('edit'), false);
  assert.equal(get('src/demo.ts'), 'original content');
});
it('does not silently apply the valid subset of a mixed batch', async (t) => {
  const { chat, get } = session(t, {}, [
    [{ id: 'one', name: 'write_files', args: { actions: [action('x'), action('x', '.env')] } }],
  ]);
  assert.equal(await chat.processInput('edit'), false);
  assert.equal(get('src/demo.ts'), 'original content');
});
it('refuses inputs that cannot fit the remaining estimated budget', async (t) => {
  const { chat, requests } = session(t, { maxTokens: '100' }, []);
  assert.equal(await chat.processInput('hello'), false);
  assert.equal(requests.length, 0);
});
it('reserves input space and caps requested output', async (t) => {
  const { chat, requests } = session(t, { maxTokens: '4000' }, ['ok']);
  assert(await chat.processInput('short'));
  assert(requests[0]!.options.maxTokens! < 4000);
});
it('limits inspection to approved, visible tracked text and literal search', (t) => {
  const { root } = project(t);
  const inspector = new ProjectInspector(root, 'src');
  assert.deepEqual(JSON.parse(inspector.result(read('list')).content).paths, ['src/demo.ts']);
  assert.equal(JSON.parse(inspector.result(read('search', { query: 'original' })).content).matches.length, 1);
  for (const path of ['outside.ts', 'src/hidden.ts', 'src/secrets.txt'])
    assert(inspector.result(read('read', { path })).isError);
});
it('returns actual code to a second model call and records both calls', async (t) => {
  const { chat, requests, root, get } = session(t, { inspect: 'src', expect: ['src/demo.ts'] }, [
    [read('read', { path: 'src/demo.ts' })],
    [write('fixed')],
  ]);
  assert(await chat.processInput('fix'));
  assert.equal(get('src/demo.ts'), 'fixed');
  assert.match(JSON.stringify(requests[1]!.messages), /original content/);
  const receipt = readReceipt('latest', root)!;
  assert.equal(receipt.usage?.totalTokens, 80);
  assert.deepEqual(
    receipt.attempts?.map((a) => a.phase),
    ['inspect', 'initial'],
  );
});
it('stops after four inspection rounds without writes', async (t) => {
  const { chat, requests, get } = session(
    t,
    { inspect: 'src' },
    Array.from({ length: 5 }, () => [read('list')]),
  );
  assert.equal(await chat.processInput('fix'), false);
  assert.equal(requests.length, 5);
  assert.equal(get('src/demo.ts'), 'original content');
});
it('rejects mixed inspection and mutation requests', async (t) => {
  const { chat, get } = session(t, { inspect: 'src' }, [[read('list'), write('changed')]]);
  assert.equal(await chat.processInput('fix'), false);
  assert.equal(get('src/demo.ts'), 'original content');
});
it('discards failed pre-apply batches and promotes only the corrected version', async (t) => {
  const { chat, requests, put, get, root } = session(
    t,
    { check: 'node check.cjs', effort: 'low', escalate: true },
    [[write('bad')], [write('fixed')]],
  );
  put('check.cjs', "require('node:assert').equal(require('node:fs').readFileSync('src/demo.ts','utf8'),'fixed')");
  assert(await chat.processInput('fix'));
  assert.equal(get('src/demo.ts'), 'fixed');
  assert.deepEqual(
    requests.map((r) => r.options.effort),
    ['low', 'medium'],
  );
  const receipt = readReceipt('latest', root)!;
  assert.deepEqual(
    receipt.checks?.map((c) => c.passed),
    [false, true],
  );
  assert(verifyReceiptState(root).ok);
});
it('failed pre-apply checks never promote the rejected target', async (t) => {
  const { chat, get } = session(t, { check: 'node check.cjs', maxTurns: '1' }, [[write('bad')]]);
  assert.equal(await chat.processInput('fix'), false);
  assert.equal(get('src/demo.ts'), 'original content');
});
it('detects an intervening user edit before promotion', async (t) => {
  const { workspace, put, get, root } = project(t);
  put('check.cjs', "require('node:fs').writeFileSync(" + JSON.stringify(join(root, 'src/demo.ts')) + ",'newer')");
  const r = await applyExternalAgentActions({
    workspace,
    rawInput: JSON.stringify({ actions: [action('proposed')] }),
    checks: [{ name: 'fixture', command: 'node check.cjs' }],
  });
  assert.equal(r.ok, false);
  assert.equal(get('src/demo.ts'), 'newer');
});
it('MCP declines inline commands without operator opt-in', async (t) => {
  const { workspace } = project(t);
  const old = process.env.MYTHOS_MCP_ALLOW_SHELL;
  delete process.env.MYTHOS_MCP_ALLOW_SHELL;
  try {
    const reply = await handleMCPMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'swd_apply', arguments: { actions: [action('x')], check: ['node check.cjs'] } },
      },
      workspace,
    );
    assert(reply && 'result' in reply && reply.result.isError);
    assert.match(JSON.stringify(reply), /Inline shell checks/);
  } finally {
    if (old !== undefined) process.env.MYTHOS_MCP_ALLOW_SHELL = old;
  }
});
for (const tools of [false, true])
  for (const id of ['openai', 'deepseek']) {
    it(id + ' uses the expected request contract, tools=' + tools, async (t) => {
      const model = id === 'openai' ? 'gpt-6-luna' : 'deepseek-flash';
      const p = new OpenAIProvider({
        id,
        apiKey: 'offline',
        baseUrl: 'https://example.invalid',
        defaultModel: 'default',
        tiers: { high: model },
      });
      let body: any;
      t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
        body = JSON.parse(String(init.body));
        return Response.json({
          choices: [{ message: { content: 'ok' } }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        });
      });
      const answer = await p.sendMessage([{ role: 'user', content: 'hi' }], {
        systemPrompt: 'test',
        maxTokens: 512,
        effort: 'high',
        tools: tools ? [FILE_ACTION_TOOL] : undefined,
      });
      assert.equal(answer.metadata.modelId, model);
      assert.equal(body.model, model);
      if (id === 'openai') {
        assert.equal(body.max_completion_tokens, 512);
        assert.equal(body.reasoning_effort, tools ? 'none' : 'high');
      } else {
        assert.equal(body.max_tokens, 512);
        assert.equal(body.thinking.type, tools ? 'disabled' : 'enabled');
      }
    });
  }
it('treats a truncated tool response as incomplete', async (t) => {
  const p = new OpenAIProvider({
    id: 'openai',
    apiKey: 'offline',
    baseUrl: 'https://example.invalid',
    defaultModel: 'gpt-6-luna',
  });
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        'data: ' +
          JSON.stringify({ choices: [{ delta: { content: 'part' }, finish_reason: 'length' }] }) +
          '\n\ndata: [DONE]\n\n',
      ),
  );
  const r = await p.streamMessage([{ role: 'user', content: 'hi' }], { systemPrompt: 'test' });
  assert.equal(r.metadata.incomplete, true);
});
it('a passing command that rewrites the staged target cannot approve different bytes', async (t) => {
  const { workspace, put, get } = project(t);
  put('format.cjs', "require('node:fs').writeFileSync('src/demo.ts','unexpected')");
  const r = await applyExternalAgentActions({
    workspace,
    rawInput: JSON.stringify({ actions: [action('proposed')] }),
    checks: [{ name: 'fixture', command: 'node format.cjs' }],
  });
  assert.equal(r.ok, false);
  assert.match(r.sandbox!.checks[0]!.outputTail, /changed the proposed output/);
  assert.equal(get('src/demo.ts'), 'original content');
});
it('does not claim success when a post-apply check rewrites a target', async (t) => {
  const { chat, put, root } = session(t, { testCmd: 'node format.cjs' }, [[write('proposed')]]);
  put('format.cjs', "require('node:fs').writeFileSync('src/demo.ts','unexpected')");
  assert.equal(await chat.processInput('update'), false);
  assert.equal(readReceipt('latest', root)?.test?.status, 'output-drift');
  assert.equal(verifyReceiptState(root).ok, false);
});
it('does not change branches in preview mode', async (t) => {
  const { chat } = session(t, { branch: 'fixture', dryRun: true }, []);
  assert.equal(await chat.setupSandbox(), null);
});
it('preserves changes after a malformed batch is rejected as a unit', async (t) => {
  const { workspace, get } = project(t);
  const rawInput = [
    '[FILE_ACTION: src/demo.ts]',
    'OPERATION: MODIFY',
    'CONTENT:',
    'unexpected',
    '[/FILE_ACTION]',
    '[FILE_ACTION: broken.ts]',
  ].join('\n');
  await assert.rejects(applyExternalAgentActions({ workspace, rawInput }));
  assert.equal(get('src/demo.ts'), 'original content');
});
it('uses the installed Anthropic SDK to serialize a request to an offline transport', async (t) => {
  const { AnthropicProvider } = await import('../src/providers/anthropic.js');
  const { MODELS } = await import('../src/config.js');
  let body: any;
  const previous = MODELS.high;
  MODELS.high = 'claude-opus-5';
  t.after(() => {
    MODELS.high = previous;
  });
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return Response.json({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 4, output_tokens: 1 },
    });
  });
  const provider = new AnthropicProvider('sk-ant-offline');
  const r = await provider.sendMessage([{ role: 'user', content: 'hi' }], {
    systemPrompt: 'test',
    effort: 'high',
  });
  assert.equal(r.text, 'ok');
  assert.deepEqual(body.thinking, { type: 'adaptive' });
  assert.deepEqual(body.output_config, { effort: 'high' });
  assert.equal(body.model, 'claude-opus-5');
});
it('stops before writing if a pre-existing receipt has lost integrity', async (t) => {
  const { workspace, root, get, put } = project(t);
  const initial = await applyExternalAgentActions({
    workspace,
    rawInput: JSON.stringify({ actions: [action('first')] }),
  });
  const receipt = readReceipt('latest', root)!;
  put('.mythos/receipts/' + initial.receipt!.id + '.json', JSON.stringify({ ...receipt, summary: 'changed' }));
  await assert.rejects(
    applyExternalAgentActions({ workspace, rawInput: JSON.stringify({ actions: [action('second')] }) }),
    /Receipt history/,
  );
  assert.equal(get('src/demo.ts'), 'first');
});
