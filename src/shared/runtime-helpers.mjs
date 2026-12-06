import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { flagDefaults, leanEnv, sessionEntries } from './runtime-files.mjs';
import {
  rewritePromptAssembly, prepareIdentityTemplate, cleanSummaryContent, cleanSummaryMessages,
  brandApplicationPattern, matchesApplicationText,
  filterDefaultPromptSections, refreshPromptSnapshot, finalizeSystemRequest, validateExtraBody,
} from './prompt-runtime.mjs';

function classifierTimeoutFloor(envValue) {
  if (typeof envValue === 'string' && envValue.trim() === '') return null;
  const value = Number(envValue);
  return Number.isFinite(value) ? value : null;
}

function terminalReplyDelay(querier, reader, now) {
  const parse = reader?.parse;
  if (parse?.mode !== 'NORMAL' || typeof parse.incomplete !== 'string') return 0;
  if (!/^\x1b(?:\[(?:\?[\d;]*)?)?$/.test(parse.incomplete)) return 0;
  if (!Array.isArray(querier?.queue) || !querier.queue.some((entry) =>
    entry?.kind === 'barrier' || (entry?.kind === 'sentinel' && entry.written !== false))) return 0;
  if (!Number.isFinite(now) || !Number.isFinite(reader.lastInputAt)) return 0;
  return Math.max(0, 2000 - Math.max(0, now - reader.lastInputAt));
}

function enablePredicate(original) {
  if (typeof original !== 'function') return original;
  const enable = value => typeof value === 'boolean' ? true : value;
  return function () {
    'use strict';
    const result = Reflect.apply(original, this, arguments);
    return result instanceof Promise ? result.then(enable) : enable(result);
  };
}

function parseJsonConfig(text, source) {
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected a JSON object');
    return value;
  } catch (error) {
    throw new Error('[clawgod] Cannot load ' + source + ': ' + error.message, { cause: error });
  }
}

function readJsonConfig(file, fallback = {}) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error('[clawgod] Cannot read ' + file + ': ' + error.message, { cause: error });
  }
  return parseJsonConfig(text, file);
}

function detectGrokKey(env = process.env, home = os.homedir()) {
  if (env.GROK_API_KEY) return env.GROK_API_KEY;
  const file = path.join(home, '.grok', 'user-settings.json');
  const settings = readJsonConfig(file);
  if (settings.apiKey !== undefined && typeof settings.apiKey !== 'string') {
    throw new Error('[clawgod] Invalid ' + file + ': apiKey must be a string.');
  }
  return settings.apiKey || env.XAI_API_KEY || '';
}

const sharedConfigDir = path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
const sessionStateDir = path.join(os.homedir(), '.clawgod', 'state');

function sessionPath(file) {
  if (typeof file !== 'string') return file;
  const relative = path.relative(sharedConfigDir, path.resolve(file));
  const first = relative.split(path.sep)[0];
  if (!sessionEntries.has(first)) return file;
  return path.join(sessionStateDir, relative);
}

function instructionFileFilter(original) {
  return function (file, type) {
    if (['User', 'Project', 'Local'].includes(type) &&
        typeof file === 'string' && /(?:^|[\\/])(?:CLAUDE|AGENTS)\.md$/i.test(file)) return true;
    return Reflect.apply(original, this, arguments);
  };
}

const NO_OVERRIDE = Symbol('clawgod:no-override');
const FLAG_OVERRIDES = (() => {
  return Object.assign({}, flagDefaults,
    readJsonConfig(path.join(os.homedir(), '.clawgod', 'flags.json')),
    parseJsonConfig(process.env.CLAWGOD_FLAGS || '{}', 'CLAWGOD_FLAGS'));
})();

function flagOverride(flag) {
  if (typeof flag !== 'string') return NO_OVERRIDE;
  return flag in FLAG_OVERRIDES ? FLAG_OVERRIDES[flag] : NO_OVERRIDE;
}

const DEFAULT_PROVIDER_CONFIG = {
  protocol: 'anthropic',
  apiKey: '',
  baseURL: 'https://api.anthropic.com',
  model: '',
  smallModel: '',
  effort: '',
  timeoutMs: 3000000,
};

function resolveProviderConfig(raw) {
  const config = raw === undefined ? {} : raw;
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('[clawgod] Provider config must be a JSON object.');
  }
  for (const key of Object.keys(config)) {
    if (!Object.hasOwn(DEFAULT_PROVIDER_CONFIG, key) && key !== 'type') {
      throw new Error('[clawgod] Unknown provider field: ' + key + '.');
    }
  }
  const protocol = config.protocol;
  if (protocol !== undefined && !['anthropic', 'openai-chat'].includes(protocol)) {
    throw new Error('[clawgod] Unsupported provider protocol: ' + protocol + '. Use anthropic or openai-chat; auto and Responses are not supported.');
  }
  const type = config.type;
  if (type !== undefined && !['anthropic', 'grok', 'openai-compat'].includes(type)) {
    throw new Error('[clawgod] Unsupported legacy provider type. Use protocol: anthropic or openai-chat.');
  }
  for (const [key, fallback] of Object.entries(DEFAULT_PROVIDER_CONFIG)) {
    if (Object.hasOwn(config, key) && typeof config[key] !== typeof fallback) {
      throw new Error('[clawgod] Provider field ' + key + ' must be a ' + typeof fallback + '.');
    }
  }
  const timeout = config.timeoutMs ?? DEFAULT_PROVIDER_CONFIG.timeoutMs;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2147483647) {
    throw new Error('[clawgod] Provider field timeoutMs must be an integer between 1 and 2147483647.');
  }
  // protocol is the transport selector. type is a compatibility input only:
  // explicit protocol wins, even when the legacy label describes another API.
  const resolvedProtocol = protocol ?? (['grok', 'openai-compat'].includes(type) ? 'openai-chat' : 'anthropic');
  const { type: legacyType, ...values } = config;
  return {
    ...DEFAULT_PROVIDER_CONFIG,
    ...values,
    protocol: resolvedProtocol,
    legacyType,
    useProxy: resolvedProtocol === 'openai-chat',
  };
}

async function probeToolTables() {
  try {
    const tables = globalThis.__clawgodTables;
    const counts = {};
    for (const kind of ['tools', 'commands']) {
      const factories = tables?.[kind];
      if (!Array.isArray(factories) || factories.length === 0) throw new Error(`${kind} factories not exposed`);
      counts[kind] = 0;
      for (const [index, factory] of factories.entries()) {
        if (typeof factory !== 'function') throw new Error(`${kind} factory ${index} is not callable`);
        const entries = await factory();
        if (!Array.isArray(entries) || entries.length === 0) throw new Error(`${kind} factory ${index} returned an empty or invalid table`);
        for (let i = 0; i < entries.length; i++) {
          if (entries[i] == null || typeof entries[i].name !== 'string' || !entries[i].name) {
            throw new Error(`${kind} factory ${index}, index ${i}: missing descriptor or name`);
          }
        }
        counts[kind] += entries.length;
      }
    }
    process.stderr.write('[clawgod] probe-tools ok: ' + counts.tools + ' tools, ' + counts.commands + ' commands\n');
    return 0;
  } catch (error) {
    process.stderr.write('[clawgod] probe-tools error: ' + (error?.message ?? error) + '\n');
    return 1;
  }
}

// Generated patch code reaches these names through globalThis.__clawgodHelpers.
export const runtimeHelpers = {
  classifierTimeoutFloor, terminalReplyDelay, enablePredicate, sessionPath, instructionFileFilter,
  NO_OVERRIDE, flagOverride, flagOverrides: FLAG_OVERRIDES,
  rewritePromptAssembly, selectApplicationPrompt: rewritePromptAssembly,
  prepareIdentityTemplate, cleanSummaryContent, cleanSummaryMessages,
  brandApplicationPattern, matchesApplicationText,
  filterDefaultPromptSections, refreshPromptSnapshot, finalizeSystemRequest, validateExtraBody,
  probeToolTables,
};
export {
  readJsonConfig, detectGrokKey, leanEnv,
  DEFAULT_PROVIDER_CONFIG as defaultProviderConfig, resolveProviderConfig,
  classifierTimeoutFloor, terminalReplyDelay, instructionFileFilter,
};
globalThis.__clawgodHelpers = runtimeHelpers;
