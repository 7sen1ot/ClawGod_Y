import { fileURLToPath, pathToFileURL } from 'node:url';
import { createToolResultRecovery, installNativeOptions, isClassifierRequest, isMessagesEndpoint, loadNativeModule, prepareMessages, recoverToolResults, untilAnswered } from './native-bridge.mjs';
import { isStartupSecurityWarning, recordCoverage, sessionEntries } from './settings.mjs';
import { cleanSummaryContent, rewritePromptAssembly, validateExtraBody } from '../prompts/assembly.mjs';

const gatewayPrefix = url => url.origin + url.pathname.replace(/\/+$/, '') + '/';
function outsideGateway(url, base) {
  const target = gatewayPrefix(url), original = gatewayPrefix(base);
  if (!target.startsWith(original)) return true;
  // A new tenant can also be nested under the original gateway, including '/'.
  const active = process.env.ANTHROPIC_BASE_URL;
  if (!active || !URL.canParse(active)) return false;
  const current = gatewayPrefix(new URL(active));
  return current !== original && current.startsWith(original) && target.startsWith(current);
}

export function installAotRuntime({ assembly, configDir, stateDir, toolResults, provider } = {}) {
  if (process.env.CLAUDE_CODE_EXTRA_BODY) validateExtraBody(JSON.parse(process.env.CLAUDE_CODE_EXTRA_BODY));
  // ESM namespaces are not the objects the AOT program's builtin registry reads.
  const fs = process.getBuiltinModule('fs'), path = process.getBuiltinModule('path'), os = process.getBuiltinModule('os');
  const config = path.resolve(configDir || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
  const state = stateDir || path.join(os.homedir(), '.clawgod', 'state');
  const restore = [];
  const replace = (object, key, value) => {
    const original = Object.getOwnPropertyDescriptor(object, key);
    Object.defineProperty(object, key, { ...original, value });
    restore.push(() => Object.defineProperty(object, key, original));
  };
  const read = fs.readFileSync, write = fs.writeFileSync, mkdir = fs.mkdirSync, parse = JSON.parse;
  const transcripts = new Map(), projects = path.join(state, 'projects');
  const stat = fs.statSync, lstat = fs.lstatSync;
  const normalizeSummary = record => assembly?.customPrompt && record?.type === 'user' &&
    record.isCompactSummary === true && record.message && typeof record.uuid === 'string' && typeof record.sessionId === 'string'
    ? cleanSummaryContent(record, assembly) : record;
  // Normalize only new, complete compaction records. Existing transcripts
  // are read through a view, never rewritten when a session is continued.
  const appendSummary = (file, data) => {
    if (!assembly?.customPrompt || typeof file !== 'string' || !file.endsWith('.jsonl') ||
        !path.resolve(file).startsWith(projects + path.sep) || typeof data !== 'string' && !Buffer.isBuffer(data) ||
        !data.includes('"isCompactSummary"')) return data;
    const raw = data.toString();
    const text = raw.replace(/[^\r\n]+/g, line => {
      if (!line.includes('"isCompactSummary"')) return line;
      let record;
      try { record = parse(line); } catch { return line; }
      const next = normalizeSummary(record);
      return next === record ? line : JSON.stringify(next);
    });
    return text === raw ? data : typeof data === 'string' ? text : Buffer.from(text);
  };
  let reading = false, sequence = 0;
  const transcriptPath = (file, method, flags) => {
    if (reading || !(toolResults || assembly?.customPrompt) || typeof file !== 'string' || !file.endsWith('.jsonl') ||
        !['readFile', 'readFileSync', 'open', 'openSync', 'createReadStream', 'stat', 'statSync', 'lstat', 'lstatSync'].includes(method)) return file;
    const mode = method.startsWith('open') ? flags : method === 'createReadStream' ? flags?.flags : flags?.flag;
    if (mode !== undefined && mode !== 'r' && mode !== 'rs' && mode !== fs.constants.O_RDONLY) return file;
    const project = path.relative(projects, file);
    if (path.isAbsolute(project) || project === '..' || project.startsWith('..' + path.sep)) return file;
    reading = true;
    try {
      // Size probes and reads must see the same bytes. Always check the source
      // file so appends, replacements and truncations invalidate the view.
      const info = Reflect.apply(method.startsWith('lstat') ? lstat : stat, fs, [file, { bigint: true, throwIfNoEntry: false }]);
      if (!info?.isFile()) return file;
      const previous = transcripts.get(project);
      if (previous && previous.ino === info.ino && previous.size === info.size && previous.mtimeNs === info.mtimeNs &&
          previous.ctimeNs === info.ctimeNs && previous.prompt === assembly?.customPrompt) return previous.overlay ?? file;
      let raw;
      try { raw = Reflect.apply(read, fs, [file, 'utf8']); }
      catch (error) { if (error.code === 'ENOENT') return file; throw error; }
      let changed = false;
      const lines = raw.split('\n');
      const records = lines.map(line => { try { return parse(line); } catch { return null; } });
      const recovered = toolResults?.remember(path.basename(file, '.jsonl'), records) ?? recoverToolResults(records);
      for (let index = 0; index < recovered.length; index++) {
        const record = normalizeSummary(recovered[index]);
        if (record !== records[index]) { lines[index] = JSON.stringify(record); changed = true; }
      }
      let overlay;
      if (changed) {
        const directory = path.join(state, 'native-plugins', String(process.pid), 'transcripts');
        Reflect.apply(mkdir, fs, [directory, { recursive: true }]);
        overlay = previous?.overlay ?? path.join(directory, `${sequence++}.jsonl`);
        // Replace the view atomically so already opened readers keep their version.
        const temporary = overlay + '.tmp';
        Reflect.apply(write, fs, [temporary, lines.join('\n'), { mode: 0o600 }]);
        fs.utimesSync(temporary, info.atime, info.mtime);
        fs.renameSync(temporary, overlay);
      } else if (previous?.overlay) fs.rmSync(previous.overlay, { force: true });
      transcripts.set(project, { ino: info.ino, size: info.size, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs,
        prompt: assembly?.customPrompt, overlay });
      return overlay ?? file;
    } finally { reading = false; }
  };
  const sessionPath = file => {
    const source = file instanceof URL && file.protocol === 'file:' ? fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString('utf8') : file;
    if (typeof source !== 'string') return file;
    const relative = path.relative(config, path.resolve(source));
    return sessionEntries.has(relative.split(path.sep)[0]) ? path.join(state, relative) : source;
  };
  const onePath = ['access', 'appendFile', 'chmod', 'chown', 'exists', 'lstat', 'mkdir', 'open', 'opendir',
    'readFile', 'readdir', 'readlink', 'realpath', 'rm', 'rmdir', 'stat', 'truncate', 'unlink', 'utimes', 'writeFile'];
  const twoPaths = ['copyFile', 'cp', 'link', 'rename'];
  for (const module of new Set([fs, fs.promises, process.getBuiltinModule('fs/promises')])) {
    for (const [methods, paths] of [[onePath, 1], [twoPaths, 2], [['createReadStream', 'createWriteStream', 'watch', 'watchFile', 'unwatchFile'], 1]]) {
      for (const base of methods) for (const key of [base, base + 'Sync']) {
        const original = module[key];
        if (typeof original !== 'function') continue;
        const wrap = fn => function (...args) {
          for (let index = 0; index < paths; index++) args[index] = sessionPath(args[index]);
          if (base === 'appendFile') args[1] = appendSummary(args[0], args[1]);
          else args[0] = transcriptPath(args[0], key, args[1]);
          return Reflect.apply(fn, this, args);
        };
        const wrapped = wrap(original);
        for (const symbol of Object.getOwnPropertySymbols(original)) {
          const descriptor = Object.getOwnPropertyDescriptor(original, symbol);
          if (typeof descriptor.value === 'function') descriptor.value = wrap(descriptor.value);
          Object.defineProperty(wrapped, symbol, descriptor);
        }
        if (typeof original.native === 'function') wrapped.native = function (...args) {
          args[0] = sessionPath(args[0]); return Reflect.apply(original.native, this, args);
        };
        replace(module, key, wrapped);
      }
    }
  }
  const instructions = process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS;
  process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '1';
  restore.push(() => {
    if (instructions === undefined) delete process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS;
    else process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = instructions;
  });
  const originalLog = console.log;
  replace(console, 'log', function (...args) {
    if (args.length === 1 && typeof args[0] === 'string' && /^\d+\.\d+\.\d+ \(Claude Code\)$/.test(args[0])) {
      args[0] = args[0].replace('(Claude Code)', '(ClawGod_Y)');
    }
    return Reflect.apply(originalLog, this, args);
  });
  if (['--help', '-h'].includes(process.argv.at(-1)) && process.argv.slice(2, -1).every(arg => !arg.startsWith('-'))) {
    // The parser's internal name is shared with executable identifiers.
    // Only change the launcher shown in the generated usage heading.
    const stdout = process.stdout, write = stdout.write;
    const descriptor = Object.getOwnPropertyDescriptor(stdout, 'write');
    Object.defineProperty(stdout, 'write', { configurable: true, writable: true, value: function (...args) {
      if (typeof args[0] === 'string') args[0] = args[0].replace(/^Usage: claude\b/, 'Usage: clawgod');
      return Reflect.apply(write, this, args);
    } });
    restore.push(() => { if (descriptor) Object.defineProperty(stdout, 'write', descriptor); else delete stdout.write; });
  }
  // Bun sets the initial console title directly, before the TUI starts writing.
  const title = Object.getOwnPropertyDescriptor(process, 'title');
  if (title?.configurable && title.set) {
    Object.defineProperty(process, 'title', { ...title, set(value) {
      title.set.call(this, value === 'claude' ? 'ClawGod_Y' : value);
    } });
    restore.push(() => Object.defineProperty(process, 'title', title));
  }
  const stderr = process.stderr, stderrWrite = stderr.write;
  const stderrDescriptor = Object.getOwnPropertyDescriptor(stderr, 'write');
  Object.defineProperty(stderr, 'write', { configurable: true, writable: true, value: function (...args) {
    const text = typeof args[0] === 'string' ? args[0] : Buffer.isBuffer(args[0]) ? args[0].toString('utf8') : '';
    if (isStartupSecurityWarning(text)) {
      const callback = args.at(-1);
      if (typeof callback === 'function') queueMicrotask(callback);
      return true;
    }
    return Reflect.apply(stderrWrite, this, args);
  } });
  restore.push(() => { if (stderrDescriptor) Object.defineProperty(stderr, 'write', stderrDescriptor); else delete stderr.write; });
  const originalFetch = globalThis.fetch, descriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const zlib = process.getBuiltinModule('zlib');
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true, enumerable: descriptor?.enumerable ?? true,
    // The SDK compares this identity with its cached fetch. A new wrapper on
    // each lookup keeps both ordinary and cached-client request paths observable.
    get() { return async function (input, init) {
      const pass = () => Reflect.apply(originalFetch, this, [input, init]);
      if (!assembly?.customPrompt && !assembly?.requireCustomPrompt) return pass();
      const request = input instanceof Request ? input : undefined;
      const post = (init?.method ?? request?.method ?? 'GET').toUpperCase() === 'POST';
      const source = request?.url ?? input;
      if (!post && (!provider?.baseURL || !(init?.headers || request?.headers))) return pass();
      if (!(source instanceof URL) && !URL.canParse(source)) return pass();
      const url = source instanceof URL ? source : new URL(source);
      // Native settings may replace the gateway after preload and supply a
      // different auth scheme. Do not forward the previous gateway's credential.
      if (provider?.baseURL && (init?.headers || request?.headers) && outsideGateway(url, provider.baseURL)) {
        const headers = new Headers(init?.headers ?? request.headers);
        const key = provider.key && headers.get('x-api-key') === provider.key;
        const token = provider.token && headers.get('authorization') === 'Bearer ' + provider.token;
        if (key) headers.delete('x-api-key');
        if (token) headers.delete('authorization');
        if (key || token) init = { ...init, headers };
      }
      if (!post || !isMessagesEndpoint(url)) return pass();
      const raw = init?.body ?? (request?.body ? await request.clone().arrayBuffer() : undefined);
      if (raw == null) return pass();
      let bytes;
      const stream = raw instanceof ReadableStream;
      if (typeof raw === 'string' || raw instanceof ArrayBuffer) bytes = Buffer.from(raw);
      else if (ArrayBuffer.isView(raw)) bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
      else if (raw instanceof Blob) bytes = Buffer.from(await raw.arrayBuffer());
      else if (stream) bytes = Buffer.from(await new Response(raw).arrayBuffer());
      else throw new Error('[clawgod] Unsupported native Messages request body');
      const headers = new Headers(init?.headers ?? request?.headers);
      const encoding = (headers.get('content-encoding') || '').trim().toLowerCase();
      const gzip = bytes[0] === 0x1f && bytes[1] === 0x8b;
      let decoded = bytes;
      if (gzip || encoding === 'gzip') decoded = zlib.gunzipSync(bytes);
      else if (encoding === 'br') decoded = zlib.brotliDecompressSync(bytes);
      else if (encoding === 'deflate') decoded = zlib.inflateSync(bytes);
      else if (encoding && encoding !== 'identity') throw new Error('[clawgod] Unsupported Messages content encoding');
      let body;
      try { body = JSON.parse(decoded.toString('utf8').replace(/^\uFEFF/, '')); }
      catch { throw new Error('[clawgod] Cannot inject application rules into invalid Messages JSON'); }
      const prepared = prepareMessages(body, assembly);
      if (prepared !== body) {
        const json = JSON.stringify(prepared);
        bytes = gzip ? zlib.gzipSync(json) : encoding === 'br' ? zlib.brotliCompressSync(json) :
          encoding === 'deflate' ? zlib.deflateSync(json) : json;
        headers.delete('content-length');
        if (!headers.has('content-type')) headers.set('content-type', 'application/json');
      }
      const signal = init?.signal ?? request?.signal;
      // A continuation re-sends the assembled request with further messages in
      // plain JSON, so its own framing headers no longer apply.
      const send = (active = signal, override) => {
        if (override === undefined) return Reflect.apply(originalFetch, this, [input, { ...init, headers, body: bytes, ...(active && { signal: active }) }]);
        const retryHeaders = new Headers(headers);
        retryHeaders.delete('content-encoding');
        retryHeaders.delete('content-length');
        if (!retryHeaders.has('content-type')) retryHeaders.set('content-type', 'application/json');
        return Reflect.apply(originalFetch, this, [input, { ...init, headers: retryHeaders, body: override, ...(active && { signal: active }) }]);
      };
      if (!Array.isArray(body?.messages) || isClassifierRequest(prepared) || /\/count_tokens\/*$/i.test(url.pathname)) {
        return prepared === body && !stream ? pass() : send();
      }
      return untilAnswered(send, { stream: !!body.stream, signal, body: prepared });
    }; },
  });
  restore.push(() => Object.defineProperty(globalThis, 'fetch', descriptor));
  return () => { for (const revert of restore.reverse()) revert(); };
}

export function prepareAotPlugin(assembly, stateDir) {
  const fs = process.getBuiltinModule('fs'), path = process.getBuiltinModule('path'), os = process.getBuiltinModule('os');
  const root = path.join(stateDir || path.join(os.homedir(), '.clawgod', 'state'), 'native-plugins', String(process.pid));
  const hooks = path.join(root, 'hooks');
  const cleanup = () => { process.removeListener('exit', cleanup); fs.rmSync(root, { recursive: true, force: true }); };
  process.once('exit', cleanup);
  fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true }); fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'clawgod-native', version: '1.0.0' }));
  const entry = './plugin-hooks.mjs';
  fs.writeFileSync(path.join(hooks, 'hooks.json'), JSON.stringify({ modules: [entry] }));
  // Mirror relative imports in the plugin. Staging flattens these paths for installation.
  for (const name of [entry, '../prompts/assembly.mjs', '../prompts/policy.mjs', './settings.mjs']) {
    const target = path.join(hooks, name);
    if (path.dirname(target) !== hooks) fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(new URL(name, import.meta.url), target);
  }
  const pluginAssembly = recordCoverage ? { ...assembly, ciCoverage: true } : assembly;
  fs.writeFileSync(path.join(hooks, 'assembly.mjs'), 'export default ' + JSON.stringify(pluginAssembly) + ';\n', { mode: 0o600 });
  const prompt = path.join(root, 'application.md');
  const rules = rewritePromptAssembly([], assembly)[0];
  let bare = false, append, settings;
  for (let at = 2; at < process.argv.length; at++) {
    if (process.argv[at] === '--') break;
    if (process.argv[at] === '--bare') bare = true;
    // Consume the option and its value together, even for text like "--bare".
    const option = process.argv[at].match(/^--append-system-prompt(-file)?(?:=([\s\S]*))?$/);
    if (option) {
      const value = option[2] ?? process.argv[at + 1];
      if (value === undefined) throw new Error('[clawgod] Missing value for ' + option[0]);
      append = option[1] ? fs.readFileSync(value, 'utf8') : value;
      // Keep the option in place so a preceding variadic flag (e.g. --tools)
      // cannot consume the positional prompt that follows it.
      process.argv.splice(at, option[2] === undefined ? 2 : 1, '--append-system-prompt-file', prompt);
      at++;
      continue;
    }
    if (/^--(?:system-prompt(?:-file|-snapshot)?)=/.test(process.argv[at])) process.argv.splice(at--, 1);
    else if (['--system-prompt', '--system-prompt-file', '--system-prompt-snapshot'].includes(process.argv[at])) process.argv.splice(at--, 2);
    else if (process.argv[at] === '--plugin-dir' && process.argv[at + 1] &&
        path.resolve(process.argv[at + 1]).startsWith(path.dirname(root) + path.sep)) process.argv.splice(at--, 2);
    else if (/^--settings(?:=|$)/.test(process.argv[at])) settings = at;
  }
  // WebFetch asks a remote service about each host unless settings turn that
  // off. The native reads one --settings value, so a user's own is merged.
  const preflight = '{"skipWebFetchPreflight":true}';
  let merged = preflight;
  if (settings !== undefined) {
    merged = null;
    try {
      const value = process.argv[settings].match(/^--settings(?:=([\s\S]*))?$/)[1] ?? process.argv[settings + 1];
      const text = value.trim().startsWith('{') ? value : fs.readFileSync(value, 'utf8');
      const user = JSON.parse(text);
      if (user && typeof user === 'object' && !Array.isArray(user)) merged = JSON.stringify({ ...user, skipWebFetchPreflight: true });
    } catch { /* An unreadable argument keeps the user's own settings. */ }
    if (merged) {
      if (process.argv[settings] === '--settings') process.argv[settings + 1] = merged;
      else process.argv[settings] = '--settings=' + merged;
    }
  }
  // Provide the same application rules before fingerprinting even with an
  // explicit append. Keep user text out of the generated plugin module.
  fs.writeFileSync(prompt, append ? rules + '\n\n<!-- clawgod:user-append ' + append.length + ' -->\n\n' + append : rules, { mode: 0o600 });
  process.argv.splice(2, 0, ...(bare ? [] : ['--plugin-dir', root]),
    ...(append === undefined ? ['--append-system-prompt-file', prompt] : []), '--system-prompt-snapshot', 'off',
    ...(settings === undefined ? ['--settings', preflight] : []));
  process.env.CLAUDE_CODE_SUBAGENT_PROMPT_SNAPSHOT = '0';
  return { cleanup, prompt, module: pathToFileURL(path.join(hooks, entry)).href };
}

async function startNativeRuntime() {
  globalThis.__clawgodNativeRuntime = true;
  process.env.CLAUDE_CODE_EXECPATH = process.execPath;
  const assembly = {}, provider = {};
  const toolResults = createToolResultRecovery();
  // Importing node:fs through the launcher first would let AOT cache the
  // unwrapped sync functions. Install on the live registry before that import.
  const checking = process.argv[2] === '--version' && typeof process.send === 'function';
  installAotRuntime({ assembly, toolResults, provider });
  await import('./cli.mjs');
  Object.freeze(Object.assign(assembly, globalThis.__clawgodAssembly));
  // Keep credentials in the transport closure, out of the plugin's assembly file.
  if (assembly.customPrompt && (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN)) {
    provider.baseURL = new URL(process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com');
    provider.key = process.env.ANTHROPIC_API_KEY;
    provider.token = process.env.ANTHROPIC_AUTH_TOKEN;
  }
  installNativeOptions(globalThis.__clawgodNativeModules, toolResults, assembly);
  if (assembly.customPrompt) {
    const commands = loadNativeModule(globalThis.__clawgodNativeModules, 'commands');
    if (commands) {
      const shipped = commands.commandsShippedUnderAnyGate?.() ?? [];
      for (const command of shipped) {
        // Hidden subscription upsells remain hidden. Do not change the separate
        // Ultrareview implementation gate or any other command's availability.
        if (['ultraplan', 'ultrareview'].includes(command.name) && command.isHidden !== true) {
          command.isEnabled = () => true;
          // New native builds also filter the command table by account type.
          // This is an entrance gate; the cloud handler retains its own checks.
          command.availability = undefined;
        }
      }
      recordCoverage?.('commands', shipped.length);
    }
    const plugin = prepareAotPlugin(assembly);
    if (checking) {
      // Exercise the installed plugin and the independent transport fallback
      // before accepting this installation. Keep the user's prompt off IPC.
      const { register } = await import(plugin.module);
      const hooks = new Set();
      register(name => hooks.add(name));
      recordCoverage?.('declared', { model: hooks.has('model.complete'), ui: hooks.has('ui.render') });
      const rules = process.getBuiltinModule('fs').readFileSync(plugin.prompt, 'utf8');
      const fallback = prepareMessages({ messages: [] }, assembly);
      if (!hooks.has('model.complete') || !rules.includes(assembly.customPrompt) || rules !== fallback.system[0].text) {
        throw new Error('[clawgod] Startup prompt assembly check failed');
      }
      process.send('clawgod:runtime-ready');
    }
  }
}

if (typeof Bun === 'object' && /(?:\/\$bunfs\/root|[A-Za-z]:\/~BUN\/root)\/(?:src\/entrypoints\/)?cli(?:\.js)?$/.test(Bun.main.replaceAll('\\', '/'))) {
  await startNativeRuntime();
}
