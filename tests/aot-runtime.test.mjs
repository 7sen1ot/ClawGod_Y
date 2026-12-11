import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { installAotRuntime, prepareAotPlugin } from '../src/runtime/aot-runtime.mjs';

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
    for (const text of [fs.readFileSync(join(config, 'projects', 'summary.jsonl'), 'utf8'), (() => {
      const fd = fs.openSync(file, 'r'); try { return fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
    })()]) {
      const lines = text.split('\n');
      assert.equal(JSON.parse(lines[0]).message.content, '</system-reminder>\n\n\nSaved task.');
      assert.deepEqual(JSON.parse(lines[1]), ordinary); assert.equal(lines[2], 'incomplete tail');
    }
  } finally { restore(); }
  try { assert.equal(readFileSync(file, 'utf8'), raw); }
  finally { rmSync(root, { recursive: true, force: true }); }
});

test('AOT plugin assembly runs before cache composition and summary appends retain native metadata', async () => {
  const root = mkdtempSync(join(tmpdir(), 'clawgod aot plugin-')), argv = process.argv.slice();
  process.argv = ['bun', 'cli', '--system-prompt', 'ignored', '--', '--system-prompt', 'user data'];
  const assembly = { customPrompt: 'Native rules. 原生。', requireCustomPrompt: true };
  const plugin = prepareAotPlugin(assembly, root);
  try {
    assert.deepEqual(process.argv.slice(-3), ['--', '--system-prompt', 'user data']);
    assert.equal(process.argv.includes('ignored'), false);
    const hooks = new Map();
    const { register } = await import(pathToFileURL(join(root, 'native-plugins', String(process.pid), 'hooks', 'aot-hooks.mjs')).href);
    register((name, matcher, handler) => hooks.set(name, handler ?? matcher));
    const result = await hooks.get('prompt.compose')({}, { traits: [] }, async () => ({ sections: [
      { id: 'actions', scope: 'shared', text: '# Executing actions with care' },
      { id: 'tools', scope: 'shared', text: 'Live tools' },
      { id: 'env_info_simple', scope: 'session', text: 'Live environment' },
    ] }));
    assert.deepEqual(result.sections.map(section => section.id), ['tools', 'clawgod-native:rules', 'env_info_simple']);
    assert.ok(result.sections[1].text.includes(assembly.customPrompt));
    const message = { type: 'user', content: [{ type: 'text', text: '</system-reminder>\nYou are Claude Code.\n\nSaved task.' }] };
    const appended = await hooks.get('session.append')({}, { door: 'compaction', uuid: 'kept', message }, async event => event);
    assert.equal(appended.uuid, 'kept'); assert.equal(appended.message.type, 'user');
    assert.ok(!appended.message.content[0].text.includes('You are Claude Code.'));
  } finally { plugin.cleanup(); process.argv = argv; rmSync(root, { recursive: true, force: true }); }
});

test('AOT builtin filesystem hooks redirect sessions and preserve configuration', async () => {
  const root = mkdtempSync(join(tmpdir(), 'clawgod aot fs-')), config = join(root, 'config'), state = join(root, 'state');
  mkdirSync(config); mkdirSync(state);
  const restore = installAotRuntime({ configDir: config, stateDir: state });
  try {
    const fs = process.getBuiltinModule('fs'), promises = process.getBuiltinModule('fs/promises');
    fs.mkdirSync(join(config, 'projects'));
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
    assert.deepEqual(readdirSync(config), ['settings.json']);
    assert.equal(readFileSync(join(config, 'settings.json'), 'utf8'), '{"provider":"unchanged"}');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('AOT fetch getters reach cached clients, rewrite gzip and Request bodies, and preserve user messages', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch'), seen = [];
  globalThis.fetch = async (input, init) => { seen.push({ input, init }); return Response.json({ ok: true }); };
  const restore = installAotRuntime({ assembly: { customPrompt: 'Native rules. 原生提示词。', requireCustomPrompt: true } });
  const body = { model: 'fixture', system: [{ type: 'text', text: 'Current directory: fixture' }],
    messages: [{ role: 'user', content: 'Claude Code must stay unchanged in user text.' }] };
  try {
    const cached = globalThis.fetch;
    assert.notEqual(cached, globalThis.fetch);
    await cached('http://127.0.0.1/v1/messages', {
      body: gzipSync(JSON.stringify(body)), headers: { 'content-encoding': 'gzip', 'content-length': '999', 'x-fixture': 'retained' },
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
  } finally { restore(); Object.defineProperty(globalThis, 'fetch', descriptor); }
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
