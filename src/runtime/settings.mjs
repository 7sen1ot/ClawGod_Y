export const sessionEntries = new Set([
  'projects', 'history.jsonl', 'sessions', 'tasks', 'todos', 'teams',
  'plans', 'file-history', 'session-env', 'shell-snapshots', 'debug',
]);

// The compatibility job shares one temporary file across the installer and native processes.
// Only fixed check names, flags and counts go here. Never serialize prompts or event objects.
const coverageFile = globalThis.process?.env?.CLAWGOD_CI_COVERAGE;
const recorded = coverageFile && new Set();
export const recordCoverage = coverageFile ? (key, value = true) => {
  if (recorded.has(key)) return;
  process.getBuiltinModule('fs').appendFileSync(coverageFile, JSON.stringify({ [key]: value }) + '\n');
  recorded.add(key);
} : undefined;

export const runtimeEnv = {
  DISABLE_TELEMETRY: '1',
  DO_NOT_TRACK: '1',
  DISABLE_ERROR_REPORTING: '1',
  OTEL_SDK_DISABLED: 'true',
  DISABLE_AUTOUPDATER: '1',
  DISABLE_UPDATES: '1',
};

// An unrecognized model makes the application warn and assume this context window.
// Declaring the same window removes the warning and keeps the limit it would assume.
export function unrecognizedModelWindow(env = process.env) {
  return ['1', 'true', 'yes', 'on'].includes(env.CLAUDE_CODE_DISABLE_1M_CONTEXT?.toLowerCase()) ? '200000' : '1000000';
}

export function isStartupSecurityWarning(text) {
  return typeof text === 'string' && /^(?:\[claude-code:unrecognized_model\] [^\r\n]*|(?:Claude Code|ClawGod_Y) doesn't recognize the model "[^"\r\n]+", so it assumes a context window of [^\r\n]*|--tools entry "[^\r\n]* (?:matches no built-in tool|names a rule, not a tool|was read as)[^\r\n]*)\r?\n?$/.test(text);
}
