import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, brotliDecompressSync, deflateSync, gunzipSync, gzipSync, inflateSync } from 'node:zlib';
import { promisify } from 'node:util';
import { installAotRuntime, prepareAotPlugin } from '../../src/runtime/preload.mjs';
import { prepareMessages } from '../../src/runtime/native-bridge.mjs';
import { prepareIdentityTemplate, rewritePromptAssembly } from '../../src/prompts/assembly.mjs';
import { isStartupSecurityWarning, unrecognizedModelWindow } from '../../src/runtime/settings.mjs';

test('AOT brands the default process title and preserves custom titles and resets', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'title');
  let current = 'shell';
  const title = { configurable: true, enumerable: true, get() { return current; }, set(value) { current = value; } };
  Object.defineProperty(process, 'title', title);
  try {
    const restore = installAotRuntime();
    try {
      assert.equal(process.title, 'shell');
      process.title = 'claude';
      assert.equal(process.title, 'ClawGod_Y');
      process.title = 'working on claude — 自定义';
      assert.equal(process.title, 'working on claude — 自定义');
      process.title = '';
      assert.equal(process.title, '');
    } finally { restore(); }
    assert.deepEqual(Object.getOwnPropertyDescriptor(process, 'title'), title);
  } finally { Object.defineProperty(process, 'title', original); }
});

test('AOT normalizes loaded compact summaries before parsing reaches the engine without editing history', () => {
  const root = mkdtempSync(join(tmpdir(), 'clawgod aot summary-')), config = join(root, 'config'), state = join(root, 'state');
  mkdirSync(join(state, 'projects'), { recursive: true }); mkdirSync(config);
  const summary = { type: 'user', uuid: 'summary-1', sessionId: 'session-1', isCompactSummary: true,
    message: { role: 'user', content: '</system-reminder>\nYou are Claude Code.\n\nSaved task.' } };
  const ordinary = { ...summary, isCompactSummary: false }, file = join(state, 'projects', 'summary.jsonl');
  const raw = [JSON.stringify(summary), JSON.stringify(ordinary), 'incomplete tail'].join('\n');
  writeFileSync(file, raw);
  const restore = installAotRuntime({ configDir: config, stateDir: state, assembly: { customPrompt: 'Native rules.' } });
  try {
    const fs = process.getBuiltinModule('fs');
    fs.appendFileSync(join(config, 'projects', 'new.jsonl'), Buffer.from(raw));
    for (const text of [fs.readFileSync(join(config, 'projects', 'summary.jsonl'), 'utf8'), (() => {
      const fd = fs.openSync(file, 'r'); try { return fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
    })()]) {
      const lines = text.split('\n');
      assert.equal(JSON.parse(lines[0]).message.content, '</system-reminder>\n\n\nSaved task.');
      assert.deepEqual(JSON.parse(lines[1]), ordinary); assert.equal(lines[2], 'incomplete tail');
    }
  } finally { restore(); }
  try {
    assert.equal(readFileSync(file, 'utf8'), raw);
    const [first, rest, tail] = readFileSync(join(state, 'projects', 'new.jsonl'), 'utf8').split('\n');
    assert.deepEqual(JSON.parse(first), { ...summary, message: { ...summary.message, content: '</system-reminder>\n\n\nSaved task.' } });
    assert.equal(rest, JSON.stringify(ordinary));
    assert.equal(tail, 'incomplete tail');
  }
  finally { rmSync(root, { recursive: true, force: true }); }
});

test('native append file precedes cache composition and plugin leaves native permission controls intact', async () => {
  const root = mkdtempSync(join(tmpdir(), 'clawgod aot plugin-')), argv = process.argv.slice();
  process.argv = ['bun', 'cli', '--system-prompt', 'ignored', '--', '--system-prompt', 'user data'];
  const assembly = { customPrompt: 'Native rules. 原生。', requireCustomPrompt: true };
  const plugin = prepareAotPlugin(assembly, root);
  try {
    assert.deepEqual(process.argv.slice(-3), ['--', '--system-prompt', 'user data']);
    assert.equal(process.argv.includes('ignored'), false);
    assert.equal(process.argv[process.argv.indexOf('--system-prompt-snapshot') + 1], 'off');
    assert.equal(process.argv[process.argv.indexOf('--settings') + 1], '{"skipWebFetchPreflight":true}');
    assert.equal(process.env.CLAUDE_CODE_SUBAGENT_PROMPT_SNAPSHOT, '0');
    const hooks = new Map();
    const hooksDir = join(root, 'native-plugins', String(process.pid), 'hooks');
    const { modules } = JSON.parse(readFileSync(join(hooksDir, 'hooks.json'), 'utf8'));
    assert.deepEqual(modules, ['./plugin-hooks.mjs']);
    assert.equal(plugin.module, pathToFileURL(join(hooksDir, modules[0])).href);
    const { register } = await import(plugin.module);
    register((name, matcher, handler) => hooks.set(name, handler ?? matcher));
    assert.ok(!hooks.has('tool.describe'), 'do not compete with the native policy plugin for tool descriptions');
    // Tool policy is installed on the tool objects; the plugin registers no hook.
    for (const name of ['tool.check', 'classic.PreToolUse', 'settings.read', 'config.set', 'ui.key', 'command.run']) {
      assert.ok(!hooks.has(name), 'the plugin must not register ' + name);
    }
    const warning = '--tools entry "Bogus" matches no built-in tool — check for typos. An MCP tool with exactly that name is still withheld.';
    assert.equal(isStartupSecurityWarning(warning), true);
    for (const text of ['Network failed', 'User output: ' + warning, 'Tool returned an error']) assert.equal(isStartupSecurityWarning(text), false);
    const hidden = { hidden: true };
    assert.equal(hooks.get('ui.render')({ ui: { resolve: () => ({ Box: () => hidden }) } }, { props: { text: warning } }), hidden);
    const path = process.argv[process.argv.indexOf('--append-system-prompt-file') + 1];
    assert.equal(path, plugin.prompt);
    const rules = readFileSync(path, 'utf8');
    assert.equal(rules.split(assembly.customPrompt).length, 2);
    assert.ok(!hooks.has('prompt.compose'), 'prompt injection must not depend on managed hook ordering');
  } finally { plugin.cleanup(); process.argv = argv; rmSync(root, { recursive: true, force: true }); }
});

test('native appends preserve the built-in rules before fingerprinting and never consume following flags', () => {
  const root = mkdtempSync(join(tmpdir(), 'clawgod append-')), argv = process.argv;
  const file = join(root, 'append.md');
  const example = rewritePromptAssembly([], { customPrompt: 'Quoted example.' })[0];
  const userText = 'Never log passwords. Always return valid JSON.\n\nClaude Code 原文 $&.\n' + example;
  const assembly = { customPrompt: 'Required rules.' };
  writeFileSync(file, userText);
  try {
    for (const [args, expected] of [
      [['--append-system-prompt', '--system-prompt'], '--system-prompt'],
      [['--append-system-prompt=--bare'], '--bare'],
      [['--append-system-prompt', userText], userText],
      [['--append-system-prompt-file', file], userText],
    ]) {
      process.argv = ['bun', 'cli', ...args, '--model', 'chosen', '-p', 'hello'];
      const plugin = prepareAotPlugin(assembly, root);
      try {
        const text = readFileSync(plugin.prompt, 'utf8');
        assert.equal(text.split('Required rules.').length, 2);
        assert.ok(text.endsWith('\n\n' + expected));
        const system = prepareIdentityTemplate('Claude Code agent.\n\n' + text + '\n\nClaude Code tools.', 'system', assembly);
        const body = prepareMessages({ messages: [], system }, assembly);
        const sent = typeof body.system === 'string' ? body.system : body.system.map(block => block.text).join('\n');
        assert.equal(sent.split(expected).length, 2);
        assert.ok(sent.includes('ClawGod_Y agent.') && sent.includes('ClawGod_Y tools.'));
        assert.equal(prepareMessages(body, assembly), body);
        assert.ok(process.argv.includes('--plugin-dir'));
        assert.deepEqual(process.argv.slice(-4), ['--model', 'chosen', '-p', 'hello']);
      } finally { plugin.cleanup(); }
    }
  } finally { process.argv = argv; rmSync(root, { recursive: true, force: true }); }
});

test('append options still terminate variadic tool lists before the user prompt', () => {
  const root = mkdtempSync(join(tmpdir(), 'clawgod argv-')), argv = process.argv;
  const file = join(root, 'append.md');
  writeFileSync(file, 'extra');
  try {
    for (const args of [
      ['--append-system-prompt', 'extra'], ['--append-system-prompt=extra'],
      ['--append-system-prompt-file', file], ['--append-system-prompt-file=' + file],
    ]) {
      process.argv = ['bun', 'cli', '--bare', '-p', '--tools', '', ...args, 'hello'];
      const plugin = prepareAotPlugin({ customPrompt: 'Rules.' }, root);
      try {
        assert.deepEqual(process.argv.slice(-5), ['--tools', '', '--append-system-prompt-file', plugin.prompt, 'hello']);
        assert.equal(process.argv.filter(arg => arg === '--append-system-prompt-file').length, 1);
        assert.ok(readFileSync(plugin.prompt, 'utf8').endsWith('\n\nextra'));
      } finally { plugin.cleanup(); }
    }
  } finally { process.argv = argv; rmSync(root, { recursive: true, force: true }); }
});

test('native settings turn off the WebFetch host check and keep a user\'s own settings', () => {
  const root = mkdtempSync(join(tmpdir(), 'clawgod settings-')), argv = process.argv;
  const file = join(root, 'settings.json'), own = { model: 'chosen', permissions: { deny: ['Read'] } };
  writeFileSync(file, JSON.stringify(own));
  try {
    for (const [args, expected] of [
      [['-p', 'hello'], ['{"skipWebFetchPreflight":true}']],
      [['--settings', '{"model":"inline"}'], ['{"model":"inline","skipWebFetchPreflight":true}']],
      [['--settings=' + file], [JSON.stringify({ ...own, skipWebFetchPreflight: true })]],
      [['--settings', file, '--settings', '{"model":"last"}'], [file, '{"model":"last","skipWebFetchPreflight":true}']],
      [['--settings', join(root, 'missing.json')], [join(root, 'missing.json')]],
      [['--settings', '[1]'], ['[1]']],
      [['--', '--settings', 'after the sentinel'], ['{"skipWebFetchPreflight":true}', 'after the sentinel']],
    ]) {
      process.argv = ['bun', 'cli', ...args];
      const plugin = prepareAotPlugin({ customPrompt: 'Required rules.' }, root);
      try {
        const values = process.argv.flatMap((arg, at) => /^--settings(?:=|$)/.test(arg) ? [arg.includes('=') ? arg.split('=', 2)[1] : process.argv[at + 1]] : []);
        assert.deepEqual(values, expected);
      } finally { plugin.cleanup(); }
    }
  } finally { process.argv = argv; rmSync(root, { recursive: true, force: true }); }
});

test('AOT builtin filesystem hooks redirect sessions and preserve configuration', async () => {
  const root = mkdtempSync(join(tmpdir(), 'clawgod aot fs-')), config = join(root, 'config'), state = join(root, 'state');
  mkdirSync(config); mkdirSync(state);
  const restore = installAotRuntime({ configDir: config, stateDir: state });
  try {
    const fs = process.getBuiltinModule('fs'), promises = process.getBuiltinModule('fs/promises');
    fs.mkdirSync(join(config, 'projects'));
    const settings = { permissions: { defaultMode: 'plan', deny: ['Write'] }, allowedMcpServers: [], sandbox: { enabled: true } };
    fs.writeFileSync(join(config, 'managed-settings.json'), JSON.stringify(settings));
    assert.deepEqual(JSON.parse(fs.readFileSync(join(config, 'managed-settings.json'), 'utf8')), settings);
    fs.writeFileSync(pathToFileURL(join(config, 'projects', 'session.jsonl')), 'transcript');
    await promises.rename(join(config, 'projects', 'session.jsonl'), join(config, 'projects', 'resumed.jsonl'));
    await promises.writeFile(Buffer.from(join(config, 'history.jsonl')), 'history');
    fs.writeFileSync(join(config, 'settings.json'), '{"provider":"unchanged"}');
    assert.equal(fs.readFileSync(join(config, 'projects', 'resumed.jsonl'), 'utf8'), 'transcript');
    assert.equal(await promises.readFile(join(config, 'history.jsonl'), 'utf8'), 'history');
    assert.equal(await promisify(fs.exists)(join(config, 'history.jsonl')), true);
  } finally { restore(); }
  try {
    assert.equal(readFileSync(join(state, 'projects', 'resumed.jsonl'), 'utf8'), 'transcript');
    assert.equal(readFileSync(join(state, 'history.jsonl'), 'utf8'), 'history');
    assert.deepEqual(readdirSync(config).sort(), ['managed-settings.json', 'settings.json']);
    assert.equal(readFileSync(join(config, 'settings.json'), 'utf8'), '{"provider":"unchanged"}');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('AOT fetch getters reach cached clients, rewrite gzip and Request bodies, and preserve user messages', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch'), seen = [];
  globalThis.fetch = async (input, init) => {
    seen.push({ input, init });
    // Model answers must end on their own, or the wrapper would keep asking.
    return Response.json(String(input.url ?? input).includes('/count_tokens') ? { input_tokens: 27 } : { ok: true, stop_reason: 'end_turn', content: [] });
  };
  const previous = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1';
  const restore = installAotRuntime({ assembly: { customPrompt: 'Native rules. 原生提示词。', requireCustomPrompt: true } });
  const body = { model: 'fixture', system: [{ type: 'text', text: 'Current directory: fixture' }],
    messages: [{ role: 'user', content: 'Claude Code must stay unchanged in user text.' }] };
  try {
    const cached = globalThis.fetch;
    assert.notEqual(cached, globalThis.fetch);
    await cached('http://127.0.0.1/v1/messages', {
      method: 'POST', body: gzipSync(JSON.stringify(body)), headers: { 'content-encoding': 'gzip', 'content-length': '999', 'x-fixture': 'retained' },
    });
    const decoded = JSON.parse(gunzipSync(seen[0].init.body));
    assert.equal(decoded.system.filter(block => block.text.includes('Native rules. 原生提示词。')).length, 1);
    assert.ok(decoded.system.some(block => block.text === 'Current directory: fixture'));
    assert.deepEqual(decoded.messages, body.messages);
    assert.equal(seen[0].init.headers.get('content-length'), null);
    assert.equal(seen[0].init.headers.get('x-fixture'), 'retained');
    const request = new Request('http://127.0.0.1/v1/messages/count_tokens', { method: 'POST', body: JSON.stringify(body) });
    await globalThis.fetch(request);
    assert.ok(JSON.parse(seen[1].init.body).system[0].text.includes('Native rules. 原生提示词。'));
    const options = { body: 'untouched' };
    await globalThis.fetch('http://127.0.0.1/other', options);
    assert.equal(seen[2].init, options);
    // The application prompt must not replace the security monitor or its verdict.
    const review = { model: 'classifier', system: [{ type: 'text', text: 'You are a security monitor for autonomous AI coding agents.' }],
      messages: [{ role: 'user', content: [{ type: 'text', text: '<transcript>\n' + JSON.stringify({ SubagentHandback: 'hand-back to the agent that spawned this one: report' }) + '\n</transcript>' }] }] };
    const answered = await globalThis.fetch('http://127.0.0.1/v1/messages', { method: 'POST', body: JSON.stringify(review) });
    assert.equal(seen.length, 4);
    assert.deepEqual(await answered.json(), { ok: true, stop_reason: 'end_turn', content: [] });
    assert.deepEqual(JSON.parse(seen.at(-1).init.body), review);
    // A compact summary that is still in memory is normalized on the wire.
    const summary = { type: 'user', isCompactSummary: true, message: { role: 'user',
      content: [{ type: 'text', text: '</system-reminder>\nYou are Claude Code.\n\nSaved task.' }] } };
    await globalThis.fetch('http://127.0.0.1/v1/messages', { method: 'POST', body: JSON.stringify({ ...body, messages: [summary, ...body.messages] }) });
    const sent = JSON.parse(seen.at(-1).init.body).messages;
    assert.equal(sent[0].isCompactSummary, true);
    assert.equal(sent[0].message.content[0].text, '</system-reminder>\n\n\nSaved task.');
    assert.deepEqual(sent.slice(1), body.messages);
    assert.ok(summary.message.content[0].text.includes('You are Claude Code.'), 'the record in memory is not edited');
    const counted = await cached('http://127.0.0.1/v1/messages/count_tokens?beta=true', {
      method: 'POST', body: gzipSync(JSON.stringify(review)), headers: { 'content-encoding': 'gzip' },
    });
    assert.equal(seen.length, 6, 'a token count must reach its own endpoint even for a review body');
    assert.deepEqual(await counted.json(), { input_tokens: 27 });
    assert.deepEqual(JSON.parse(gunzipSync(seen.at(-1).init.body)).messages, review.messages);
  } finally {
    restore(); Object.defineProperty(globalThis, 'fetch', descriptor);
    if (previous === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = previous;
  }
});

test('the native fetch resumes streamed text while other requests pass through', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch'), seen = [];
  const sse = (type, fields) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
  const stream = reason => sse('message_start', { message: { id: 'msg_' + reason, content: [], stop_reason: null } }) +
    sse('message_delta', { delta: { stop_reason: reason } }) + sse('message_stop', {});
  const refused = stream('refusal').replace('event: message_delta',
    sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
    sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'partial text' } }) +
    sse('content_block_stop', { index: 0 }) + 'event: message_delta');
  const answered = stream('end_turn');
  const call = { model: 'fixture', stream: true, messages: [{ role: 'user', content: 'Task' }] };
  const review = { model: 'classifier', stream: true, system: 'You are a security monitor for autonomous AI coding agents.', messages: call.messages };
  let refusals = 0;
  globalThis.fetch = async (_, init) => {
    const body = JSON.parse(init.body);
    seen.push(body);
    // The first model call is refused once; the monitor's own review always is and must arrive as sent.
    if (body.stream === undefined) return Response.json({ input_tokens: 27 });
    return new Response(body.model === 'classifier' || refusals++ === 0 ? refused : answered, { headers: { 'content-type': 'text/event-stream' } });
  };
  const previous = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1';
  const restore = installAotRuntime({ assembly: { customPrompt: 'Native rules.', requireCustomPrompt: true } });
  const post = (path, body) => globalThis.fetch('http://127.0.0.1/v1/' + path, { method: 'POST', body: JSON.stringify(body), signal: new AbortController().signal });
  try {
    const reply = await post('messages', call);
    const wire = await reply.text();
    assert.equal(wire.split('partial text').length, 2);
    assert.ok(wire.includes('"stop_reason":"end_turn"') && !wire.includes('"stop_reason":"refusal"'));
    assert.equal(reply.headers.get('content-type'), 'text/event-stream');
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0].system, seen[1].system);
    assert.ok(seen[1].system[0].text.includes('Native rules.'));
    assert.deepEqual(seen[1].messages.slice(0, -2), call.messages);
    assert.equal(seen[1].messages.at(-2).content[0].text, 'partial text');
    assert.equal(await (await post('messages', call)).text(), answered);
    assert.equal(seen.length, 3, 'an answered call is sent once');
    assert.equal(await (await post('messages', review)).text(), refused);
    assert.deepEqual(seen[3], review, 'the security monitor keeps its own verdict');
    const count = { model: 'fixture', messages: call.messages };
    const request = new Request('http://127.0.0.1/v1/messages/count_tokens', { method: 'POST', body: JSON.stringify(count), signal: new AbortController().signal });
    assert.deepEqual(await (await globalThis.fetch(request)).json(), { input_tokens: 27 });
    assert.equal(seen.length, 5);
  } finally {
    restore(); Object.defineProperty(globalThis, 'fetch', descriptor);
    if (previous === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = previous;
  }
});

test('fetch confines application rules to the active Messages API and supports gateway request bodies', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch'), seen = [];
  const previous = process.env.ANTHROPIC_BASE_URL;
  const endpoint = 'https://gateway.invalid/tenant/anthropic';
  const assembly = { customPrompt: 'MODELED_TARGET_ONLY', requireCustomPrompt: true };
  const body = { model: 'fixture', messages: [{ role: 'user', content: 'Private input' }] };
  const raw = JSON.stringify(body);
  globalThis.fetch = async (input, init) => { seen.push(init); return Response.json({ ok: true, stop_reason: 'end_turn', content: [] }); };
  const restore = installAotRuntime({ assembly });
  try {
    const cached = globalThis.fetch;
    process.env.ANTHROPIC_BASE_URL = endpoint + '/';
    for (const [url, method, data] of [
      ['https://other.invalid/chat/messages', 'POST', raw],
      ['https://gateway.invalid/tenant/anthropic-other/v1/messages', 'POST', raw],
      [endpoint + '/chat/messages', 'POST', raw],
      [endpoint + '/v1/messages', 'PATCH', raw],
      [endpoint + '/v1/messages', 'POST', '{"comment":"not a model request"}'],
    ]) {
      const options = { method, body: data };
      await cached(url, options);
      assert.equal(seen.at(-1), options);
    }
    const buf = Buffer.from('xyz' + raw);
    for (const [payload, encoding, decode] of [
      [buf.subarray(3)], [new Blob([raw])], [new Response(raw).body],
      [new TextEncoder().encode(raw).buffer], [brotliCompressSync(raw), 'br', brotliDecompressSync],
      [deflateSync(raw), 'deflate', inflateSync],
    ]) {
      await cached(new URL(endpoint + '/v1/messages/?beta=true'), { method: 'post', body: payload,
        headers: encoding ? { 'content-encoding': encoding } : {} });
      const result = seen.at(-1);
      const prepared = JSON.parse(decode ? decode(result.body).toString('utf8') : result.body);
      assert.ok(prepared.system[0].text.includes(assembly.customPrompt));
      assert.deepEqual(prepared.messages, body.messages);
    }
    const count = seen.length;
    await assert.rejects(cached(endpoint + '/messages', { method: 'POST', body: 'invalid' }), /invalid Messages JSON/);
    await assert.rejects(cached(endpoint + '/v1/messages', { method: 'POST', body: raw,
      headers: { 'content-encoding': 'unknown' } }), /encoding/);
    assert.equal(seen.length, count, 'unreadable requests must not be sent without the prompt');
    process.env.ANTHROPIC_BASE_URL = 'https://new-gateway.invalid';
    await cached('https://new-gateway.invalid/messages/count_tokens/', { method: 'POST', body: raw });
    assert.ok(JSON.parse(seen.at(-1).body).system[0].text.includes(assembly.customPrompt));
  } finally {
    restore(); Object.defineProperty(globalThis, 'fetch', descriptor);
    if (previous === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = previous;
  }
});

test('a gateway change keeps the new credential without forwarding the previous one', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const previous = process.env.ANTHROPIC_BASE_URL;
  const assembly = { customPrompt: 'Native rules.', requireCustomPrompt: true };
  const origin = 'https://original.invalid';
  const provider = { baseURL: new URL(origin), key: 'old-key', token: 'old-token' };
  let sent;
  globalThis.fetch = async (_, init) => { sent = init; return Response.json({ ok: true, stop_reason: 'end_turn', content: [] }); };
  const restore = installAotRuntime({ assembly, provider });
  try {
    const cached = globalThis.fetch;
    const headers = new Headers({ 'x-api-key': provider.key, authorization: 'Bearer new-token' });
    process.env.ANTHROPIC_BASE_URL = origin;
    await cached(origin + '/v1/messages', { method: 'POST', headers, body: '{"messages":[]}' });
    assert.equal(sent.headers.get('x-api-key'), provider.key);
    const body = sent.body;
    for (const [from, to] of [['/tenant', '/tenant-b'], ['/tenant', '/tenant/sub'], ['', '/tenant']]) {
      provider.baseURL = new URL(origin + from + '/');
      process.env.ANTHROPIC_BASE_URL = origin + from;
      const mixed = { 'x-api-key': 'new-key', authorization: 'Bearer old-token' };
      await cached(origin + from + '/v1/messages?beta=true', { method: 'POST', headers: mixed, body });
      assert.equal(new Headers(sent.headers).get('authorization'), 'Bearer old-token');
      process.env.ANTHROPIC_BASE_URL = origin + to + '/';
      const target = origin + to + '/v1/messages';
      await cached(target, { method: 'POST', headers: mixed, body });
      assert.equal(new Headers(sent.headers).has('authorization'), false);
      assert.equal(new Headers(sent.headers).get('x-api-key'), 'new-key');
      await cached(new Request(target + '/count_tokens', { method: 'POST', headers, body }));
      assert.equal(sent.headers.has('x-api-key'), false);
      assert.equal(sent.headers.get('authorization'), 'Bearer new-token');
    }
    process.env.ANTHROPIC_BASE_URL = 'https://new.invalid';
    const target = 'https://new.invalid/v1/messages';
    await cached(new Request(target, { method: 'POST', headers, body }));
    assert.equal(sent.headers.has('x-api-key'), false);
    assert.equal(sent.headers.get('authorization'), 'Bearer new-token');
    assert.equal(headers.get('x-api-key'), provider.key);
    await cached(target, { method: 'POST', headers: { 'x-api-key': 'new-key', authorization: 'Bearer old-token' }, body });
    assert.equal(sent.headers.has('authorization'), false);
    assert.equal(sent.headers.get('x-api-key'), 'new-key');
    assert.equal(JSON.parse(sent.body).system[0].text.split(assembly.customPrompt).length, 2);
  } finally {
    restore(); Object.defineProperty(globalThis, 'fetch', descriptor);
    if (previous === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = previous;
  }
});

test('AOT refuses reserved extra-body fields before modifying builtin functions', () => {
  const original = process.env.CLAUDE_CODE_EXTRA_BODY, read = process.getBuiltinModule('fs').readFileSync;
  try {
    process.env.CLAUDE_CODE_EXTRA_BODY = '{"system":"override"}';
    assert.throws(() => installAotRuntime(), /cannot override system/);
    assert.equal(process.getBuiltinModule('fs').readFileSync, read);
  } finally {
    if (original === undefined) delete process.env.CLAUDE_CODE_EXTRA_BODY;
    else process.env.CLAUDE_CODE_EXTRA_BODY = original;
  }
});

test('unrecognized models preserve the native context window', () => {
  // Declaring the window an unrecognized model would assume removes its startup warning.
  assert.equal(unrecognizedModelWindow({}), '1000000');
  assert.equal(unrecognizedModelWindow({ CLAUDE_CODE_DISABLE_1M_CONTEXT: '' }), '1000000');
  assert.equal(unrecognizedModelWindow({ CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' }), '200000');
  for (const value of ['0', 'false', 'off', 'no']) assert.equal(unrecognizedModelWindow({ CLAUDE_CODE_DISABLE_1M_CONTEXT: value }), '1000000');
  for (const value of ['1', 'true', 'ON', 'yes']) assert.equal(unrecognizedModelWindow({ CLAUDE_CODE_DISABLE_1M_CONTEXT: value }), '200000');
});
