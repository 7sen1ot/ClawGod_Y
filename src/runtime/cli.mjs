#!/usr/bin/env bun
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runtimeEnv, unrecognizedModelWindow } from './settings.mjs';
import { prepareMessages } from './native-options.mjs';
import { defaultProviderConfig as defaultConfig, resolveProviderConfig, readJsonConfig, detectGrokKey } from '../providers/config.mjs';

const runtimeDir = process.env.CLAWGOD_RUNTIME_DIR || dirname(fileURLToPath(import.meta.url));
process.env.CLAWGOD_RUNTIME_DIR = runtimeDir;
const clawgodDir = join(homedir(), '.clawgod');
if (process.argv[2] === 'import') {
  try { await (await import('../providers/import-provider.mjs')).runImport(process.argv.slice(3)); }
  catch (error) { console.error('[clawgod] ' + error.message); process.exit(1); }
  process.exit(0);
}
if (['update', 'upgrade'].includes(process.argv[2]) || (process.argv.length === 3 && process.argv[2] === '--uninstall')) {
  try {
    const installer = await import('../installer/install-runtime.mjs');
    if (process.argv[2] === '--uninstall') await installer.uninstallRuntime();
    else {
      if (process.argv.length > 4) throw new Error('Usage: clawgod update [latest|stable|version]');
      await installer.installRuntime(process.argv[3] || 'latest', { update: true });
    }
  } catch (error) { console.error('[clawgod] ' + error.message); process.exit(1); }
  process.exit(0);
}
if (!globalThis.__clawgodNativeRuntime) throw new Error('[clawgod] Use the clawgod launcher to run the native AOT executable.');
// A flag-looking token can also be the value of --append-system-prompt.
// Skip assembly only for a standalone flag or a plain subcommand help page.
const versionOnly = ['--version', '-v', '--help', '-h'].includes(process.argv.at(-1)) &&
  process.argv.slice(2, -1).every(arg => !arg.startsWith('-'));
Object.assign(process.env, runtimeEnv);
process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS ??= unrecognizedModelWindow();
process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS ??= '1';

let resolved;
if (!versionOnly) {
  mkdirSync(join(clawgodDir, 'state'), { recursive: true });
  const configFile = join(clawgodDir, 'provider.json');
  const config = readJsonConfig(configFile, null);
  try {
    resolved = resolveProviderConfig(config ?? defaultConfig);
    if (!Object.hasOwn(config ?? {}, 'timeoutMs')) delete resolved.timeoutMs;
  } catch (error) {
    throw new Error('[clawgod] Cannot load ' + configFile + ': ' + error.message);
  }
} else {
  resolved = resolveProviderConfig(defaultConfig);
}

if (resolved.model) process.env.ANTHROPIC_MODEL = resolved.model;
if (resolved.smallModel) process.env.ANTHROPIC_SMALL_FAST_MODEL = resolved.smallModel;
if (resolved.useProxy) {
  let _proxyKey = resolved.apiKey || '';
  if (!_proxyKey && resolved.legacyType === 'grok') _proxyKey = detectGrokKey();
  if (resolved.baseURL === 'https://api.anthropic.com' || !resolved.baseURL) {
    if (resolved.legacyType === 'grok') resolved.baseURL = 'https://api.x.ai/v1';
    else throw new Error('[clawgod] openai-chat requires an explicit baseURL, for example https://example.com/v1');
  }
  if (_proxyKey) {
    const { startProxy } = await import('../providers/openai-proxy.mjs');
    const _proxy = startProxy({
      apiKey: _proxyKey,
      baseURL: resolved.baseURL,
      model: resolved.model || '',
      effort: process.env.CLAUDE_CODE_EFFORT_LEVEL ?? resolved.effort,
      timeoutMs: process.env.API_TIMEOUT_MS ?? resolved.timeoutMs,
    }, body => prepareMessages(body, globalThis.__clawgodAssembly));
    delete process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:' + _proxy.port;
    process.env.ANTHROPIC_AUTH_TOKEN = 'proxy-passthrough';
    process.env.CLAUDE_CODE_ATTRIBUTION_HEADER = '0';
    process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS ??= '1';
    process.on('exit', function () { try { _proxy.stop(); } catch {} });
    process.stderr.write('[clawgod] OpenAI Chat Completions proxy on port ' + _proxy.port + '\n');
  } else {
    throw new Error('[clawgod] openai-chat requires an API key (grok also accepts GROK_API_KEY, XAI_API_KEY or ~/.grok/user-settings.json)');
  }
} else if (resolved.apiKey) {
  const previousBase = process.env.ANTHROPIC_BASE_URL;
  if (resolved.baseURL) process.env.ANTHROPIC_BASE_URL = resolved.baseURL;
  const endpoint = new URL(process.env.ANTHROPIC_BASE_URL || defaultConfig.baseURL);
  if (endpoint.origin !== defaultConfig.baseURL) {
    delete process.env.ANTHROPIC_API_KEY;
    if (resolved.model) process.env.ANTHROPIC_DEFAULT_FABLE_MODEL ??= resolved.model;
    // Two tenants can share an origin while requiring different credentials.
    const existingToken = previousBase && URL.canParse(previousBase) &&
      new URL(previousBase).href.replace(/\/+$/, '') === endpoint.href.replace(/\/+$/, '') &&
      process.env.ANTHROPIC_AUTH_TOKEN?.trim();
    process.env.ANTHROPIC_AUTH_TOKEN = existingToken || resolved.apiKey;
  } else {
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    process.env.ANTHROPIC_API_KEY = resolved.apiKey;
  }
} else if (resolved.baseURL && resolved.baseURL !== 'https://api.anthropic.com') {
  process.env.ANTHROPIC_BASE_URL ??= resolved.baseURL;
}

if (resolved.effort) {
  process.env.CLAUDE_CODE_EFFORT_LEVEL ??= resolved.effort;
}

if (resolved.timeoutMs) {
  process.env.API_TIMEOUT_MS ??= String(resolved.timeoutMs);
}
// Check the required prompt during the installer's version probe without starting a provider.
const startupCheck = process.argv[2] === '--version' && typeof process.send === 'function';
if (!versionOnly || startupCheck) {
  const builtinPromptFile = join(runtimeDir, 'system-prompt.md');
  let _customPrompt = '';
  try {
    _customPrompt = readFileSync(builtinPromptFile, 'utf8').trim();
    if (!_customPrompt) throw new Error('file is empty');
  } catch (error) {
    process.stderr.write('[clawgod] Cannot load required system-prompt.md: ' + error.message + '\n');
    process.exit(1);
  }
  let _identityMarkers;
  const _extra = readJsonConfig(join(clawgodDir, 'assembly.json'));
  if (Array.isArray(_extra.identityMarkers)) _identityMarkers = _extra.identityMarkers;
  globalThis.__clawgodAssembly = Object.freeze({
    customPrompt: _customPrompt,
    requireCustomPrompt: true,
    stripMemory: _extra.stripMemory,
    identityMarkers: _identityMarkers && Object.freeze(_identityMarkers.slice()),
  });
}
