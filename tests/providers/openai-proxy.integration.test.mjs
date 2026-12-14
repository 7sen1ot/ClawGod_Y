import assert from 'node:assert/strict';
import { test } from 'bun:test';
import * as proxyModule from '../../src/providers/openai-proxy.mjs';

import { prepareMessages } from '../../src/runtime/native-bridge.mjs';

const { startProxy } = proxyModule;

test('chat proxy restores the parent turn and application prefix for a Messages thread', async () => {
  const seen = [];
  const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    seen.push(await req.json());
    return Response.json({ id: 'reply-' + seen.length, choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  } });
  const assembly = { customPrompt: 'Fixture rules. 原生。', requireCustomPrompt: true };
  const proxy = startProxy({ apiKey: 'test', baseURL: 'http://127.0.0.1:' + upstream.port + '/v1' },
    body => prepareMessages(body, assembly));
  const send = (body, path = '/v1/messages/?beta=true') => fetch('http://127.0.0.1:' + proxy.port + path, {
    method: 'POST', body: JSON.stringify({ model: 'test', ...body }),
  });
  try {
    const messages = [{ role: 'user', content: 'Request' }];
    for (const body of [{ messages }, prepareMessages({ messages }, assembly)]) {
      const response = await send(body);
      assert.equal(response.status, 200);
      await response.text();
      const request = seen.at(-1);
      assert.equal(request.messages[0].role, 'system');
      assert.equal(request.messages[0].content.split(assembly.customPrompt).length, 2);
      assert.deepEqual(request.messages.slice(1), messages);
    }
    const first = await (await send({ thread: { type: 'create' }, system: 'Original context.', messages,
      tools: [{ name: 'lookup', input_schema: { type: 'object' } }] })).json();
    const parent = seen.at(-1);
    const next = { role: 'user', content: 'Follow-up' };
    const delta = { thread: { type: 'continue', previous_message_id: first.id }, messages: [next] };
    const second = await (await send(delta)).json();
    assert.deepEqual(seen.at(-1).messages, [...parent.messages, { role: 'assistant', content: 'ok' }, next]);
    assert.match(seen.at(-1).messages[0].content, /Original context/);
    assert.equal(seen.at(-1).messages[0].content.split(assembly.customPrompt).length, 2);
    assert.deepEqual(seen.at(-1).tools, parent.tools);
    const count = await send(delta, '/v1/messages/count_tokens');
    const full = await send({ system: 'Original context.', messages: [...messages, { role: 'assistant', content: 'ok' }, next],
      tools: [{ name: 'lookup', input_schema: { type: 'object' } }] }, '/v1/messages/count_tokens');
    assert.deepEqual(await count.json(), await full.json());
    const branch = await (await send({ ...delta, thread: { type: 'continue_no_save', previous_message_id: first.id } })).json();
    assert.deepEqual(seen.at(-1).messages, seen.at(-2).messages);
    const before = seen.length;
    for (const id of [branch.id, 'missing']) {
      const response = await send({ ...delta, thread: { type: 'continue', previous_message_id: id } });
      assert.equal(response.status, 400);
    }
    assert.equal(seen.length, before);
    await send({ ...delta, thread: { type: 'continue', previous_message_id: second.id }, system: 'New context.' });
    assert.match(seen.at(-1).messages[0].content, /New context/);
    assert.deepEqual(seen.at(-1).messages.slice(1), [...seen.at(-2).messages.slice(1), { role: 'assistant', content: 'ok' }, next]);
  } finally { proxy.stop(); upstream.stop(true); }
});

test('Bun HTTP integration: tool round trip, streaming usage, errors, count and timeout', async () => {
  const calls = [];
  let mode = 'tool';
  let toolFinish = 'tool_calls';
  const upstream = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      assert.equal(new URL(req.url).pathname, '/v1/chat/completions');
      assert.equal(req.headers.get('authorization'), 'Bearer fixture-key');
      const body = await req.json();
      calls.push(body);
      if (mode === 'tool' || mode === 'text') {
        assert.deepEqual(body.messages.slice(0, 2), [
          { role: 'system', content: 'top-level instructions' },
          { role: 'system', content: 'inline instructions\nadditional context' },
        ]);
      }
      if (mode === 'error') return Response.json({ error: { message: 'slow down' } }, { status: 429, headers: { 'retry-after': '2' } });
      if (mode === 'timeout') return new Response(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(':waiting\n\n')); },
      }), { headers: { 'content-type': 'text/event-stream' } });
      const tool = mode === 'tool';
      const message = tool ? { content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }] } : { content: 'file read' };
      const finish_reason = tool ? toolFinish : 'stop';
      const usage = { prompt_tokens: 42, completion_tokens: 9 };
      if (!body.stream) return Response.json({ id: 'fixture', choices: [{ message, finish_reason }], usage });
      const delta = tool ? { tool_calls: message.tool_calls.map(t => ({ ...t, index: 0 })) } : message;
      const chunks = [
        { id: 'fixture', choices: [{ delta, finish_reason: null, index: 0 }] },
        { id: 'fixture', choices: [{ delta: {}, finish_reason, index: 0 }] },
        { choices: [], usage },
      ];
      const wire = new TextEncoder().encode(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n');
      let offset = 0;
      return new Response(new ReadableStream({
        pull(c) {
          if (offset >= wire.length) return c.close();
          c.enqueue(wire.slice(offset, offset + 5)); offset += 5;
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const config = { baseURL: `http://127.0.0.1:${upstream.port}/v1`, apiKey: 'fixture-key' };
  const proxy = startProxy(config);
  let timedProxy;
  async function send(body, path = '/v1/messages', server = proxy) {
    return fetch(`http://127.0.0.1:${server.port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }
  try {
    for (const finish of ['tool_calls', 'stop']) for (const stream of [false, true]) {
      toolFinish = finish;
      mode = 'tool';
      const first = { model: 'fixture-model', system: 'top-level instructions', messages: [
        { role: 'system', content: [{ type: 'text', text: 'inline instructions', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'additional context' }] },
        { role: 'user', content: 'Read README.md' },
      ], tools: [{ name: 'read_file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }], tool_choice: { type: 'tool', name: 'read_file' }, max_tokens: 100, stream };
      const r = await send(first);
      assert.equal(r.status, 200);
      let content;
      if (stream) {
        const events = (await r.text()).split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
        assert.equal(events.at(-1).type, 'message_stop');
        assert.equal(events.at(-2).delta.stop_reason, 'tool_use');
        assert.deepEqual(events.at(-2).usage, { input_tokens: 42, output_tokens: 9 });
        content = events.filter(e => e.type === 'content_block_start').map(e => e.content_block);
        content[0].input = JSON.parse(events.find(e => e.delta?.type === 'input_json_delta').delta.partial_json);
      } else {
        const message = await r.json();
        assert.equal(message.stop_reason, 'tool_use');
        content = message.content;
      }
      assert.deepEqual(content, [{ type: 'tool_use', id: 'call-1', name: 'read_file', input: { path: 'README.md' } }]);
      const callsAfterReply = calls.length;
      const repeatCount = await send(first, '/v1/messages/count_tokens');
      assert.equal(repeatCount.headers.get('x-clawgod-token-count'), 'upstream');
      assert.equal((await repeatCount.json()).input_tokens, 42);
      const longer = { ...first, messages: [...first.messages, { role: 'user', content: 'continue' }] };
      const longerCount = await send(longer, '/v1/messages/count_tokens');
      assert.equal(longerCount.headers.get('x-clawgod-token-count'), 'estimate');
      assert.ok((await longerCount.json()).input_tokens > 42);
      assert.equal(calls.length, callsAfterReply);
      mode = 'text';
      const second = await send({ ...first, stream: false, tool_choice: { type: 'auto' }, messages: [...first.messages, { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'README contents' }] }] });
      assert.equal((await second.json()).content[0].text, 'file read');
      assert.deepEqual(calls.at(-1).messages.at(-1), { role: 'tool', tool_call_id: 'call-1', content: 'README contents' });
      const beforeCount = calls.length;
      const count = await send(first, '/v1/messages/count_tokens');
      assert.equal(count.headers.get('x-clawgod-token-count'), 'upstream');
      assert.equal((await count.json()).input_tokens, 42);
      const uncached = await send({ ...first, model: 'uncached-model' }, '/v1/messages/count_tokens');
      assert.equal(uncached.headers.get('x-clawgod-token-count'), 'estimate');
      assert.ok((await uncached.json()).input_tokens > 0);
      assert.equal(calls.length, beforeCount);
      mode = 'error';
      const error = await send(first);
      assert.equal(error.status, 429);
      assert.equal(error.headers.get('retry-after'), '2');
      assert.equal((await error.json()).error.type, 'rate_limit_error');
    }
    mode = 'timeout';
    timedProxy = startProxy({ ...config, timeoutMs: 500 });
    const timed = await send({ model: 'fixture', stream: true, messages: [{ role: 'user', content: 'hi' }] }, '/v1/messages', timedProxy);
    assert.equal(timed.status, 200);
    const text = await timed.text();
    assert.match(text, /event: error/);
    assert.doesNotMatch(text, /event: message_stop/);
  } finally {
    proxy.stop();
    timedProxy?.stop();
    upstream.stop(true);
  }
});
