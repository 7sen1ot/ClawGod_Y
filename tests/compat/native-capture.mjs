import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve, sep } from 'node:path';
import { enableAotPreload, patchAotIdentities } from '../../src/native/aot-patches.mjs';
import { readRuntimeSource } from '../../scripts/runtime-sources.mjs';

const original = process.argv[2];
if (!original) throw new Error('Usage: bun tests/compat/native-capture.mjs <original-native-executable>');
const root = mkdtempSync(join(tmpdir(), 'clawgod native 中文-')), runtime = join(root, 'runtime space');
const userText = 'USER_DATA_UNCHANGED: Claude Code. 保留用户原文。';
const prompt = ('Native application rules. 原生提示词。\n' + 'Long prompt support. '.repeat(400)).trim();

// Keep the fixture's own native process and any MCP children in one Windows
// job, so a successful CLI exit cannot leave a server holding the temp HOME.
let kernel, ptr;
if (process.platform === 'win32') {
  const ffi = await import('bun:ffi'); ptr = ffi.ptr;
  kernel = ffi.dlopen('kernel32.dll', {
    CreateJobObjectW: { args: ['ptr', 'ptr'], returns: 'ptr' },
    SetInformationJobObject: { args: ['ptr', 'u32', 'ptr', 'u32'], returns: 'bool' },
    OpenProcess: { args: ['u32', 'bool', 'u32'], returns: 'ptr' },
    AssignProcessToJobObject: { args: ['ptr', 'ptr'], returns: 'bool' },
    CloseHandle: { args: ['ptr'], returns: 'bool' },
  }).symbols;
}

async function capture(binary, name, expectedPrompt, bare, extra = [], userInput = userText) {
  const home = join(root, name); mkdirSync(join(home, 'config'), { recursive: true });
  writeFileSync(join(home, 'CLAUDE.md'), 'AUTO_INSTRUCTION_SHOULD_NOT_LOAD');
  writeFileSync(join(home, 'AGENTS.md'), 'AUTO_AGENTS_SHOULD_NOT_LOAD');
  const retry = name === 'embedded search retry';
  // The search selector only checks availability. No tool is executed.
  if (retry) for (const name of ['bfs', 'ugrep']) {
    writeFileSync(join(home, name + (process.platform === 'win32' ? '.exe' : '')), '', { mode: 0o755 });
  }
  const bodies = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const body = await request.json();
    if (request.url.includes('count_tokens')) return Response.json({ input_tokens: 10 });
    bodies.push(body);
    if (retry && bodies.length === 1) return Response.json({ type: 'error', error: { type: 'api_error', message: 'retry fixture' } },
      { status: 503, headers: { 'retry-after-ms': '1' } });
    return Response.json({ id: 'msg_native_fixture', type: 'message', role: 'assistant', model: body.model,
      content: [{ type: 'text', text: (userInput === '/compact' ? 'You are Claude, an AI assistant created by Anthropic.\n\n' : '') + 'NATIVE_RUNTIME_RESPONSE_OK' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 } });
  } });
  let timer, job;
  try {
    if (kernel) {
      job = kernel.CreateJobObjectW(null, null); assert.ok(job);
      const limits = Buffer.alloc(144); limits.writeUInt32LE(0x2000, 16);
      assert.equal(kernel.SetInformationJobObject(job, 9, ptr(limits), limits.length), true);
    }
    const child = spawn(binary, ['--print', ...(bare ? ['--bare'] : []), '--permission-mode', 'default', '--model', 'claude-sonnet-4-6', ...extra, userInput], {
      windowsHide: true, cwd: home, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
        ...(retry && { EMBEDDED_SEARCH_TOOLS: '1', PATH: home + delimiter + process.env.PATH, PATHEXT: process.env.PATHEXT }),
        TEMP: root, TMP: root, TMPDIR: root, HOME: home, USERPROFILE: home, IS_SANDBOX: '1',
        CLAUDE_CONFIG_DIR: join(home, 'config'), CLAWGOD_RUNTIME_DIR: runtime,
        ANTHROPIC_API_KEY: 'local-fixture-key', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
        CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
        DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', DISABLE_ERROR_REPORTING: '1' },
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', text => stdout += text);
    child.stderr.setEncoding('utf8').on('data', text => stderr += text);
    if (kernel) {
      const handle = kernel.OpenProcess(0x0101, false, child.pid);
      assert.ok(handle);
      try { assert.equal(kernel.AssignProcessToJobObject(job, handle), true); }
      finally { kernel.CloseHandle(handle); }
    }
    timer = setTimeout(() => { if (job) kernel.CloseHandle(job); job = null; child.kill(); }, 30_000);
    const code = await new Promise((done, reject) => { child.once('error', reject); child.once('close', done); });
    assert.equal(code, 0, stderr);
    if (expectedPrompt) assert.ok(!/clawgod-native:.*(?:skipped|did not load)/.test(stderr), stderr);
    if (userInput !== '/compact') assert.ok(stdout.includes('NATIVE_RUNTIME_RESPONSE_OK'), stdout);
    assert.ok(bodies.length > 0, 'native program must reach the local API');
    // The native client can also fall back to non-streaming after a JSON response.
    if (retry) assert.ok(bodies.length >= 2, 'the client must retry the failed request');
    for (const body of bodies) {
      if (name === 'patched haiku' || name === 'option as user append') assert.equal(body.model, 'claude-haiku-5-5', 'full prompt formatting must not change the requested model');
      const text = body.system.map(block => block.text).join('\n');
      if (expectedPrompt) {
        const header = body.system.findIndex(block => block.text.startsWith('x-anthropic-billing-header:'));
        if (header !== -1) assert.equal(header, 0, 'billing header must precede the application rules');
        if (!bare && userInput !== '/compact') {
          for (const name of ['Glob', 'Grep']) assert.equal(body.tools.some(tool => tool.name === name), !retry, name);
          if (retry) {
            const shell = body.tools.find(tool => tool.name === 'Bash');
            assert.equal(shell.description.split('Use bfs for file-name searches').length - 1, 1);
          }
        }
        assert.equal(text.split(expectedPrompt).length - 1, 1, 'the current prompt must appear exactly once');
        assert.doesNotMatch(text, /\bClaude Code\b|This iteration of Claude|The most recent Claude models|built on Anthropic's Claude Agent SDK/i);
        for (const tool of body.tools ?? []) {
          if (!tool.name.startsWith('mcp__')) assert.doesNotMatch(tool.description ?? '', /\bClaude Code\b/i);
        }
        if (extra.includes('--append-system-prompt')) {
          const append = extra[extra.indexOf('--append-system-prompt') + 1];
          if (append === 'NATIVE_USER_APPEND') assert.equal(text.split(append).length, 2);
          else assert.ok(body.system.some(block => block.text.trim().endsWith(append)));
        }
        assert.ok(!text.includes("You are a Claude agent, built on Anthropic's Claude Agent SDK."));
        assert.ok(!text.includes('CUSTOM_BASE_MUST_NOT_OVERRIDE_RULES'), 'custom base must not replace application rules');
        if (!bare && userInput !== '/compact') assert.ok(text.includes(home.replaceAll('\\', '/')) || text.includes(home), 'live working-directory context must survive');
      } else assert.ok(!text.includes('clawgod:custom-prompt'));
      assert.ok(JSON.stringify(body.messages).includes(userText));
      if (expectedPrompt) assert.doesNotMatch(JSON.stringify(body.messages),
        /You are Claude(?: Code)?[.,]|You are powered by the model |Co-Authored-By: Claude |Generated with \[ClawGod_Y\]\(https:\/\/claude\./);
      if (userInput !== '/compact') assert.ok(body.tools.some(tool => tool.name === 'Read'));
    }
    const state = expectedPrompt ? join(home, '.clawgod', 'state') : join(home, 'config');
    assert.ok(readdirSync(join(state, 'projects'), { recursive: true }).some(file => file.endsWith('.jsonl')));
    if (expectedPrompt) assert.equal(existsSync(join(home, 'config', 'projects')), false);
    if (userInput === '/compact') {
      const records = readdirSync(join(state, 'projects'), { recursive: true }).filter(file => file.endsWith('.jsonl'))
        .flatMap(file => readFileSync(join(state, 'projects', file), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
      const summaries = records.filter(record => record.isCompactSummary);
      assert.ok(summaries.length, 'native compaction must save a marked summary');
      assert.ok(summaries.some(record => JSON.stringify(record).includes('NATIVE_RUNTIME_RESPONSE_OK')));
      assert.ok(summaries.every(record => !JSON.stringify(record).includes('You are Claude')), 'only generated summary identities should be normalized\n' + stderr);
    }
    console.log(`[native-capture] ${name}: ${bodies.length} real native requests; prompt and transcript paths verified`);
    return /AUTO_(?:INSTRUCTION|AGENTS)_SHOULD_NOT_LOAD/.test(JSON.stringify(bodies));
  } finally {
    clearTimeout(timer); if (job) kernel.CloseHandle(job); server.stop(true);
  }
}

try {
  mkdirSync(runtime);
  for (const name of ['aot-runtime.mjs', 'native-options.mjs', 'aot-hooks.mjs', 'cli.mjs', 'settings.mjs', 'runtime-helpers.mjs', 'prompt-runtime.mjs',
    'prompt-policy.mjs', 'openai-proxy.mjs']) writeFileSync(join(runtime, name), readRuntimeSource(name));
  writeFileSync(join(runtime, 'system-prompt.md'), prompt);
  const output = join(root, process.platform === 'win32' ? 'claude.patched.exe' : 'claude.patched');
  writeFileSync(output, enableAotPreload(patchAotIdentities(readFileSync(resolve(original))).binary, join(runtime, 'aot-runtime.mjs')), { mode: 0o755, flag: 'wx' });
  const check = join(runtime, 'startup-check.mjs');
  writeFileSync(check, readRuntimeSource('startup-check.mjs'));
  const options = { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 40_000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
      HOME: root, USERPROFILE: root, TMP: root, TEMP: root, TMPDIR: root, CLAWGOD_RUNTIME_DIR: runtime } };
  const broken = spawnSync(process.execPath, [check, output], { ...options,
    env: { ...options.env, CLAWGOD_RUNTIME_DIR: join(root, 'missing runtime') } });
  if (broken.error) throw broken.error;
  assert.notEqual(broken.status, 0);
  assert.match(broken.stdout + broken.stderr, /required system-prompt\.md/);
  const startup = spawnSync(process.execPath, [check, output], options);
  if (startup.error) throw startup.error;
  assert.equal(startup.status, 0, startup.stderr);
  for (const args of [[], ['plugin'], ['mcp'], ['mcp', 'add'], ['ultrareview']]) {
    const help = spawnSync(output, [...args, '--help'], options);
    if (help.error) throw help.error;
    assert.equal(help.status, 0, help.stderr);
    const prose = help.stdout.replace(/\s+/g, ' ');
    assert.match(prose, /ClawGod_Y/);
    assert.doesNotMatch(prose, /Claude Code/);
    if (!args.length) {
      assert.match(prose, /^Usage: clawgod\b/);
      assert.match(prose, /More directories Aide can access/);
    }
    if (args[1] === 'add') assert.match(prose, /claude mcp add --transport http/);
    if (args[0] === 'ultrareview') assert.match(prose, /project settings can run programs/);
  }
  await capture(resolve(original), 'original bare', null, true);
  assert.equal(await capture(resolve(original), 'original ordinary', null, false), true, 'the original must load the seeded instruction file');
  await capture(output, 'patched bare', prompt, true);
  const updated = 'Updated native rules. 更新后立即生效。';
  writeFileSync(join(runtime, 'system-prompt.md'), updated);
  await capture(output, 'updated bare', updated, true);
  await capture(output, 'user append', updated, false, ['--append-system-prompt', 'NATIVE_USER_APPEND']);
  await capture(output, 'flag as user append', updated, true, ['--append-system-prompt', '--help']);
  await capture(output, 'option as user append', updated, false, ['--append-system-prompt', '--system-prompt', '--model', 'claude-haiku-5-5']);
  assert.equal(await capture(output, 'patched ordinary', updated, false,
    ['--system-prompt', 'CUSTOM_BASE_MUST_NOT_OVERRIDE_RULES']), false, 'automatic instruction loading must be disabled');
  const resumed = 'Resumed native rules. 恢复会话使用当前提示词。';
  writeFileSync(join(runtime, 'system-prompt.md'), resumed);
  await capture(output, 'patched ordinary', resumed, false, ['--continue']);
  await capture(output, 'patched ordinary', resumed, false, ['--continue'], '/compact');
  const project = join(root, 'patched ordinary', '.clawgod', 'state', 'projects');
  const transcript = readdirSync(project, { recursive: true }).filter(file => file.endsWith('.jsonl'))
    .map(file => join(project, file)).find(file => readFileSync(file, 'utf8').includes('"isCompactSummary":true'));
  const legacy = readFileSync(transcript, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  for (const record of legacy) if (record.isCompactSummary) {
    const content = record.message.content;
    if (typeof content === 'string') record.message.content = 'You are Claude Code.\n\n' + content;
    else for (const block of content) if (block.type === 'text') { block.text = 'You are Claude Code.\n\n' + block.text; break; }
  }
  writeFileSync(transcript, legacy.map(record => JSON.stringify(record)).join('\n') + '\n');
  await capture(output, 'patched ordinary', resumed, false, ['--continue']);
  assert.ok(readFileSync(transcript, 'utf8').includes('You are Claude Code.'), 'loading a legacy summary must not rewrite saved history');
  await capture(output, 'patched haiku', resumed, false, ['--model', 'claude-haiku-5-5']);
  await capture(output, 'embedded search retry', resumed, false);
} finally {
  if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error('Invalid fixture cleanup path');
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
