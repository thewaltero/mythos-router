import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { AnthropicProvider } from '../src/providers/anthropic.js';
import { ChatSession } from '../src/commands/chat.js';
import { getOrchestrator } from '../src/client.js';
import { readReceipt, verifyReceipt } from '../src/receipts.js';
import { MODELS } from '../src/config.js';

for (const method of ['streamMessage', 'sendMessage'] as const) {
  it(method + ' uses adaptive thinking on Opus 5 and Sonnet 5', async () => {
    const p = new AnthropicProvider('offline');
    let body: any;
    function capture(b: unknown) { body = b; throw new Error('offline'); }
    Object.defineProperty(p, 'client', { value: { messages: { stream: capture, create: capture } } });
    for (const [effort, model] of [['medium', 'claude-sonnet-5'], ['high', 'claude-opus-5']] as const) {
      const previous = MODELS[effort];
      try {
        MODELS[effort] = model;
        body = undefined;
        await assert.rejects(p[method]([{role: 'user', content: 'hello'}], {effort, systemPrompt: 'test'}));
        assert.equal(body.model, model);
        assert.deepEqual(body.thinking, {type: 'adaptive'});
        assert.deepEqual(body.output_config, {effort});
      } finally { MODELS[effort] = previous; }
    }
  });
}

for (const repaired of [true, false]) {
  it('rechecks the final repair and retains the original before hash, pass=' + repaired, async t => {
    const root = mkdtempSync(join(tmpdir(), 'repair-test-'));
    const key = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'offline';
    t.after(() => {
      if (key === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = key;
      rmSync(root, {recursive:true, force:true});
    });
    writeFileSync(join(root, 'value.txt'), 'original');
    writeFileSync(join(root, 'check.cjs'), [
      "const fs = require('node:fs')",
      "fs.appendFileSync('attempts.txt','x')",
      "require('node:assert').equal(fs.readFileSync('value.txt','utf8'),'correct')",
    ].join('\n'));
    const noop = () => {};
    const session = new ChatSession({
      testCmd: 'node check.cjs', maxTestRetries:'1', maxTurns:'2', tools:true, provider:'openai',
    }, { startLoading:noop, stopLoading:noop, updateLoading:noop, write:noop,
      log:noop, success:noop, error:noop, warn:noop, divider:noop }, root);
    let calls = 0;
    const provider = getOrchestrator(session.workspace);
    t.mock.method(provider, 'streamMessage', async () => {
      const content = ++calls === 1 ? 'wrong' : repaired ? 'correct' : 'still wrong';
      const actions = [{path:'value.txt', operation:'MODIFY', description:'update', content}];
      if (calls === 2) actions.push({path:'extra.txt',operation:'CREATE',description:'helper',content:'ok'});
      return {
        text:'', thinking:'', toolCalls:[{id:'call_' + calls, name:'write_files', args:{actions}}],
        metadata:{providerId:'offline',modelId:'fixture',fallbackTriggered:false,incomplete:false},
        usage:{inputTokens:10,outputTokens:20,latencyMs:1},
      };
    });
    assert.equal(await session.processInput('update value'), repaired);
    assert.equal(calls, 2);
    assert.equal(readFileSync(join(root, 'attempts.txt'), 'utf8'), 'xx');
    const receipt = readReceipt('latest', root)!;
    assert.equal(receipt.test?.passed, repaired);
    assert.equal(receipt.usage?.totalTokens, 60);
    assert.equal(receipt.files.length, 2);
    assert.equal(receipt.files[0]?.before?.sha256, createHash('sha256').update('original').digest('hex'));
    assert.equal(verifyReceipt(receipt, root).ok, true);
  });
}
