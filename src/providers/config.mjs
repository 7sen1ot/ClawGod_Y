import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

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

export { readJsonConfig, detectGrokKey, DEFAULT_PROVIDER_CONFIG as defaultProviderConfig, resolveProviderConfig };
