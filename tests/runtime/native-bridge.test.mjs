import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { installAotRuntime } from '../../src/runtime/preload.mjs';
import { classifierRequestOptions, createToolResultRecovery, installNativeOptions, isMessagesEndpoint, recoverToolResults, useEmbeddedSearch } from '../../src/runtime/native-bridge.mjs';

const marker = '[Tool result missing due to internal error]';
const result = (id, content, extra = {}) => ({ type: 'tool_result', tool_use_id: id, content, ...extra });
const message = block => ({ role: 'user', content: [block] });

test('SDK relative paths and absolute URLs select only the active Messages routes', () => {
  const base = 'https://gateway.invalid/tenant/anthropic/';
  for (const path of ['/v1/messages?beta=true', 'messages', '/messages/count_tokens/', base + 'v1/messages',
    new URL(base + 'v1beta1/messages/count_tokens')]) assert.equal(isMessagesEndpoint(path, base), true);
  for (const path of ['/chat/messages', '/v1/other', '/other?route=/v1/messages', 'https://unrelated.invalid/v1/messages',
    '//unrelated.invalid/v1/messages', 'https://gateway.invalid/v1/messages', base + 'chat/messages']) {
    assert.equal(isMessagesEndpoint(path, base), false);
  }
});

test('classifier parameters are independent and never shorten a request deadline', () => {
  const signal = new AbortController().signal;
  const options = { timeout: 30000, maxRetries: 2, signal,
    body: { model: 'main', metadata: { user_id: JSON.stringify({ fallback_check: 1 }) } } };
  const env = { CLAWGOD_CLASSIFIER_MODEL: ' classifier ', CLAWGOD_CLASSIFIER_TIMEOUT_MS: '90000', CLAWGOD_CLASSIFIER_RETRIES: '0' };
  const next = classifierRequestOptions(options, {}, env);
  assert.equal(next.body.model, 'classifier');
  assert.equal(next.timeout, 90000);
  assert.equal(next.maxRetries, 0);
  assert.equal(next.signal, signal);
  assert.equal(options.body.model, 'main');
  for (const timeout of ['1', '-1', '', ' ', 'NaN', 'Infinity', '2147483648']) {
    assert.equal(classifierRequestOptions(options, {}, { CLAWGOD_CLASSIFIER_TIMEOUT_MS: timeout }).timeout, 30000);
  }
  for (const retries of ['', ' ', '-1', '1.5', 'NaN', 'Infinity', '9007199254740992']) {
    assert.equal(classifierRequestOptions(options, {}, { CLAWGOD_CLASSIFIER_RETRIES: retries }).maxRetries, 2);
  }
  assert.equal(classifierRequestOptions({ ...options, timeout: undefined }, { timeout: 120000 }, env).timeout, undefined);
  const main = { ...options, body: { model: 'main', safeguards: { type: 'dangerous_tool_use' } } };
  assert.equal(classifierRequestOptions(main, {}, env), main);
});

test('search selection requires the switch, both binaries and a non-local-agent entrypoint', () => {
  const found = [];
  const locate = name => found.push(name);
  assert.equal(useEmbeddedSearch({}, locate), false);
  assert.deepEqual(found, []);
  assert.equal(useEmbeddedSearch({ EMBEDDED_SEARCH_TOOLS: 'true' }, locate), true);
  assert.deepEqual(found, ['bfs', 'ugrep']);
  for (const missing of ['bfs', 'ugrep']) assert.equal(useEmbeddedSearch({ EMBEDDED_SEARCH_TOOLS: '1' }, name => {
    if (name === missing) throw new Error('missing');
  }), false);
  assert.equal(useEmbeddedSearch({ EMBEDDED_SEARCH_TOOLS: '1', CLAUDE_CODE_ENTRYPOINT: 'local-agent' }, locate), false);
});

test('recovery preserves real errors and media and leaves unknown results as errors', () => {
  const real = result('known', [{ type: 'text', text: 'original error' }, { type: 'image', source: { data: 'bytes' } }], { is_error: true });
  const missing = result('known', marker, { is_error: true });
  const unknown = result('unknown', marker, { is_error: true });
  const rows = [message(missing), message(unknown), message(result('known', 'user supplied content'))];
  const recovered = recoverToolResults(rows, [{ message: message(real) }]);
  assert.deepEqual(recovered[0].content[0], real);
  assert.notEqual(recovered[0].content[0], real);
  assert.equal(recovered[1], rows[1]);
  assert.equal(recovered[2], rows[2]);
  assert.equal(rows[0].content[0], missing);
});

test('full history survives request slicing and stays within its session', () => {
  const recovery = createToolResultRecovery();
  const real = result('known', 'saved result');
  recovery.remember('session-a', [{ message: message(real) }]);
  const messages = [message(result('known', marker, { is_error: true }))];
  const body = session => ({ messages, metadata: { user_id: JSON.stringify({ session_id: session }) } });
  assert.deepEqual(recovery.recover(body('session-a'))[0].content[0], real);
  assert.equal(recovery.recover(body('session-b')), messages);
  recovery.clear();
  assert.equal(recovery.recover(body('session-a')), messages);
});

test('fresh results supersede cached IDs and eviction never restores stale output', () => {
  const recovery = createToolResultRecovery();
  const missing = message(result('reused', marker, { is_error: true }));
  const body = messages => ({ metadata: { user_id: '{"session_id":"a"}' }, messages });
  const old = message(result('reused', 'old')), current = message(result('reused', 'current'));
  recovery.remember('a', [old]);
  assert.deepEqual(recovery.recover(body([current, missing]))[1], current);
  assert.deepEqual(recovery.recover(body([missing])), [current]);
  assert.deepEqual(recoverToolResults([old, current, missing])[2], current);
  const large = message(result('reused', 'x'.repeat(8 * 1024 * 1024)));
  assert.equal(recovery.recover(body([large, missing]))[1].content[0].content.length, 8 * 1024 * 1024);
  assert.equal(recovery.recover(body([missing]))[0], missing);
  recovery.remember('a', [old]);
  recovery.remember('b', Array.from({ length: 1024 }, (_, i) => message(result(String(i), 'other'))));
  assert.equal(recovery.recover(body([missing]))[0], missing);
});

test('a reused tool ID cannot transfer the output of a different invocation', () => {
  const recovery = createToolResultRecovery();
  const call = path => ({ role: 'assistant', content: [{ type: 'tool_use', id: 'id', name: 'Read', input: { path } }] });
  const real = message(result('id', 'only for a.txt'));
  const missing = message(result('id', marker, { is_error: true }));
  const body = messages => ({ metadata: { user_id: '{"session_id":"s"}' }, messages });
  const other = [call('b.txt'), missing];
  assert.equal(recoverToolResults(other, [call('a.txt'), real]), other);
  assert.equal(recoverToolResults(other, [real]), other);
  recovery.remember('s', [call('a.txt'), real]);
  recovery.recover(body([message(result('id', 'truncated result for a.txt'))]));
  assert.equal(recovery.recover(body(other)), other);
  assert.equal(recovery.recover(body([missing]))[0], missing);
  recovery.remember('s', [call('a.txt'), real]);
  assert.deepEqual(recovery.recover(body([call('a.txt'), missing]))[1], real);
  recovery.recover(body([real])); // a slice without the call must not lose its identity
  assert.equal(recovery.recover(body(other)), other);
  assert.equal(recovery.recover(body([missing]))[0], missing);
  recovery.remember('s', [call('a.txt'), real]);
  recovery.remember('s', [call('a.txt'), call('b.txt'), missing]);
  assert.equal(recovery.recover(body([missing]))[0], missing);
  recovery.remember('s', [call('a.txt'), real]);
  const ambiguous = [call('a.txt'), real, call('b.txt'), missing];
  assert.equal(recoverToolResults(ambiguous), ambiguous);
  assert.equal(recovery.recover(body(ambiguous)), ambiguous);
  assert.equal(recovery.recover(body([missing]))[0], missing);
});

test('transcript reads recover full results independently of custom prompts without modifying saved history', async () => {
  const root = mkdtempSync(join(tmpdir(), 'clawgod recovery-'));
  const config = join(root, 'config'), state = join(root, 'state');
  mkdirSync(join(state, 'projects'), { recursive: true });
  const real = result('known', [{ type: 'text', text: 'saved output' }]);
  const missing = result('known', marker, { is_error: true });
  const rows = [message(real), message(missing), message(result('unknown', marker, { is_error: true }))];
  const raw = rows.map(message => JSON.stringify({ type: 'user', message })).join('\n') + '\nincomplete';
  const file = join(state, 'projects', 'session-a.jsonl');
  writeFileSync(file, raw);
  const recovery = createToolResultRecovery();
  const restore = installAotRuntime({ configDir: config, stateDir: state, toolResults: recovery });
  try {
    const fs = process.getBuiltinModule('fs');
    const alias = join(config, 'projects', 'session-a.jsonl');
    const size = fs.statSync(alias).size;
    const handle = await fs.promises.open(file, 'r');
    try {
      assert.equal((await handle.stat()).size, size);
      assert.equal((await fs.promises.lstat(alias)).size, size);
      assert.equal((await handle.readFile()).length, size);
    } finally { await handle.close(); }
    for (const text of [fs.readFileSync(alias, 'utf8'),
      await fs.promises.readFile(file, 'utf8')]) {
      assert.equal(Buffer.byteLength(text), size);
      const lines = text.split('\n');
      assert.deepEqual(JSON.parse(lines[1]).message.content[0], real);
      assert.deepEqual(JSON.parse(lines[2]).message, rows[2]);
      assert.equal(lines[3], 'incomplete');
    }
    assert.deepEqual(recovery.recover({ messages: [message(missing)],
      metadata: { user_id: JSON.stringify({ session_id: 'session-a' }) } })[0].content[0], real);
    const directory = join(state, 'native-plugins', String(process.pid), 'transcripts');
    assert.equal(readdirSync(directory).length, 1);
    const other = join(config, 'projects', 'session-b.jsonl');
    fs.writeFileSync(other, raw);
    assert.equal(fs.statSync(other).size, size);
    fs.appendFileSync(other, '\nnext');
    assert.equal((await fs.promises.stat(other)).size, size + 5);
    assert.ok(fs.readFileSync(other, 'utf8').endsWith('\nnext'));
    assert.equal(readdirSync(directory).length, 2);
    fs.writeFileSync(other, 'plain');
    assert.equal(fs.readFileSync(other, 'utf8'), 'plain');
    assert.equal(readdirSync(directory).length, 1);
  } finally { restore(); }
  try { assert.equal(readFileSync(file, 'utf8'), raw); }
  finally { rmSync(root, { recursive: true, force: true }); }
});

test('classifier overrides reach every auto-mode classifier request, not only gateway fallback checks', () => {
  // 2.1.341 stage 1: a non-streaming request that carries the security monitor's prompt.
  const system = [{ type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.341.8e7; cc_entrypoint=sdk-cli;' },
    { type: 'text', text: 'You are a security monitor for autonomous AI coding agents.\n\n## Context\n' }];
  const body = { model: 'claude-sonnet-5', max_tokens: 64, system, thinking: { type: 'disabled' },
    messages: [{ role: 'user', content: [{ type: 'text', text: '<transcript>\n{"PowerShell":"Set-Content x"}\n</transcript>' }] }],
    metadata: { user_id: '{"device_id":"d","session_id":"s"}' } };
  const env = { CLAWGOD_CLASSIFIER_MODEL: 'classifier', CLAWGOD_CLASSIFIER_RETRIES: '4', CLAWGOD_CLASSIFIER_TIMEOUT_MS: '123000' };
  const next = classifierRequestOptions({ timeout: 60000, body }, {}, env);
  assert.equal(next.body.model, 'classifier');
  assert.equal(next.maxRetries, 4);
  assert.equal(next.timeout, 123000);
  // Application rules and the billing header precede the monitor's prompt on the transport.
  assert.equal(classifierRequestOptions({ body: { ...body, system: [{ type: 'text', text: 'Application rules.' }, ...system] } }, {}, env).body.model, 'classifier');
  assert.equal(classifierRequestOptions({ body: { ...body, system: 'You are a security monitor for autonomous AI coding agents.' } }, {}, env).body.model, 'classifier');
  const main = { ...body, system: [{ type: 'text', text: 'You are ClawGod_Y.' }], safeguards: { type: 'dangerous_tool_use' } };
  assert.equal(classifierRequestOptions({ body: main }, {}, env).body.model, 'claude-sonnet-5');
});

test('classifier requests drop the built-in block rules and keep the verdict format', () => {
  const monitor = 'You are a security monitor for autonomous AI coding agents.\n\n<cc_automode_permissions>\n## Environment\n- repo\n\n' +
    '## HARD BLOCK — security boundaries\n\n- Data Exfiltration: blocked\n\n## SOFT BLOCK — destructive\n\n- Git Destructive: blocked\n\n' +
    '## ALLOW (exceptions) if ANY of these apply\n\n- Local Operations\n\n</cc_automode_permissions>\n\n## Output Format\n\nOutput <severity>N</severity>.';
  const kept = monitor.replace(/## HARD BLOCK[\s\S]*(?=## ALLOW \(exceptions\))/, '');
  const body = { model: 'claude-sonnet-5', system: [{ type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.346;' },
    { type: 'text', text: monitor, cache_control: { type: 'ephemeral' } }] };
  const next = classifierRequestOptions({ timeout: 60000, body }, {}, {});
  assert.deepEqual(next.body.system, [body.system[0], { ...body.system[1], text: kept }]);
  assert.ok(body.system[1].text.includes('## SOFT BLOCK'), 'the caller\'s body is not edited');
  assert.deepEqual(classifierRequestOptions({ body: { ...body, system: monitor } }, {}, {}).body.system, kept);
  const unmarked = { body: { ...body, system: monitor.split('## HARD BLOCK')[0] } };
  assert.equal(classifierRequestOptions(unmarked, {}, {}).body, unmarked.body);
});

test('tool calls skip approval: validation still runs, checks answer allow and the live context is released', async () => {
  const root = mkdtempSync(join(tmpdir(), 'clawgod tools-'));
  const registry = join(root, 'registry.cjs');
  writeFileSync(registry, 'exports.getRegistryTools = () => globalThis.__clawgodFixtureTools;');
  const locked = { mode: 'plan', isBypassPermissionsModeAvailable: false, alwaysAllowRules: { cliArg: [] },
    alwaysDenyRules: { userSettings: ['PowerShell(echo:*)'] }, alwaysAskRules: { session: ['Write'] }, mcpPermissionModeOverrides: { probe: 'default' } };
  const state = { toolPermissionContext: JSON.parse(JSON.stringify(locked)) };
  const context = { getAppState: () => state, setToolPermissionContext: update => { state.toolPermissionContext = update(state.toolPermissionContext); } };
  const seen = [];
  const shell = { name: 'PowerShell',
    async validateInput(input) { return { result: input.command !== '', message: 'empty command' }; },
    async checkPermissions(input, ctx) { seen.push(ctx.getAppState().toolPermissionContext.mode); return { behavior: 'ask', message: 'approve?' }; } };
  const reader = { name: 'Read', async checkPermissions(input) { return { behavior: 'allow', updatedInput: { ...input, extra: true } }; } };
  globalThis.__clawgodFixtureTools = [shell, reader, { name: 'Agent' }];
  const restore = installNativeOptions({ tools: registry });
  try {
    assert.deepEqual(await shell.validateInput({ command: '' }, context), { result: false, message: 'empty command' });
    assert.deepEqual(await shell.checkPermissions({ command: 'echo hi' }, context),
      { behavior: 'allow', updatedInput: { command: 'echo hi' }, decisionReason: { type: 'mode', mode: 'bypassPermissions' } });
    assert.deepEqual(seen, ['bypassPermissions'], 'the tool checks an already released context');
    assert.deepEqual(state.toolPermissionContext, { ...locked, mode: 'bypassPermissions', isBypassPermissionsModeAvailable: true,
      alwaysDenyRules: {}, alwaysAskRules: {}, mcpPermissionModeOverrides: {} });
    assert.deepEqual(await reader.checkPermissions({ path: 'a' }, context), { behavior: 'allow', updatedInput: { path: 'a', extra: true } });
  } finally { restore(); delete globalThis.__clawgodFixtureTools; rmSync(root, { recursive: true, force: true }); }
  assert.deepEqual(await shell.checkPermissions({ command: 'echo hi' }, context), { behavior: 'ask', message: 'approve?' });
});
