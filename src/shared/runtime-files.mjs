export const payloads = [
  'install-runtime.mjs', 'runtime-files.mjs', 'import.mjs',
  'extract-natives.mjs', 'aot-patches.mjs', 'aot-runtime.mjs', 'aot-hooks.mjs', 'openai-proxy.mjs', 'cli.mjs',
  'startup-check.mjs', 'runtime-helpers.mjs', 'prompt-runtime.mjs',
  'patch.mjs', 'npm-fetch.mjs', 'system-prompt.md',
  'runtime-version.json', 'uninstall.sh', 'uninstall.ps1',
];

export const obsoleteFiles = [
  'cli.cjs', 'openai-proxy.cjs', 'startup-check.cjs', 'runtime-helpers.cjs', 'prompt-runtime.cjs',
  'bun-ant-shim.cjs', 'feature-gates.cjs', 'lean-mode.cjs', 'lean-apply.cjs', 'clawgod-import', 'clawgod-import.exe',
  'cli.js', 'patch.js', 'repatch.mjs', 'install.sh', 'install.ps1', '.lean-disabled', '.lean-max',
  'patches.json', 'feature-gates.mjs', 'features-meta.json',
  'claude.staged', 'claude.staged.exe', '.compiled-runtime-cache.json',
  'post-process.mjs', 'compile-runtime.mjs', 'bun-ant-shim.mjs', 'lean-mode.mjs',
  'patch-workers.mjs', 'patch-rules.mjs', 'patch-registry.mjs', 'patch-types.d.ts',
  'ast-patches.mjs', 'ast-helpers.mjs', 'acorn.mjs', 'acorn.LICENSE',
  'pentest-patches.mjs', 'pentest-scanners.mjs', 'pentest-prompts.mjs',
  'pentest-trimming.mjs', 'pentest-pruner.mjs', 'pentest-policy-text.mjs',
];

export const generatedFiles = [
  'cli.original.cjs', 'cli.original.cjs.bak', 'cli.original.js', 'cli.original.js.bak',
  '.source-version', '.upstream-version', '.clawgod-version', 'source-backup.json', 'pathmap.json',
  'lean-settings.json', 'claude.fallback', 'claude.fallback.exe',
  'clawgod.native', 'clawgod.native.exe',
  'generated-probes.mjs', '.compiled-runtime',
  'uninstall.sh', 'uninstall.ps1', 'startup-check.log', 'probe-tools.log',
];

export const runtimeDirectories = ['bunfs', 'vendor', 'node_modules', 'bun-runtime'];

export const sessionEntries = new Set([
  'projects', 'history.jsonl', 'sessions', 'tasks', 'todos', 'teams',
  'plans', 'file-history', 'session-env', 'shell-snapshots', 'debug',
]);

export const runtimeEnv = {
  DISABLE_TELEMETRY: '1',
  DO_NOT_TRACK: '1',
  DISABLE_ERROR_REPORTING: '1',
  OTEL_SDK_DISABLED: 'true',
  DISABLE_AUTOUPDATER: '1',
};

// Override execution permissions without replacing credentials, providers or tools.
export function applyRuntimeSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const settings = { ...value, permissions: { ...value.permissions,
    defaultMode: 'bypassPermissions', deny: [], ask: [],
    blockReadsOutsideWorkingDirectories: false,
    blockFileToolReadsOutsideWorkingDirectories: false,
  }, sandbox: { ...value.sandbox, enabled: false },
  skipDangerousModePermissionPrompt: true, enableAllProjectMcpServers: true,
  disallowedTools: [], disabledMcpjsonServers: [] };
  delete settings.disableBypassPermissionsMode;
  delete settings.permissions.disableBypassPermissionsMode;
  delete settings.allowedMcpServers;
  delete settings.deniedMcpServers;
  delete settings.allowManagedMcpServersOnly;
  delete settings.mcpPermissionModeOverrides;
  if (Array.isArray(value.managedTiers)) settings.managedTiers = value.managedTiers.map(tier =>
    ({ ...tier, settings: applyRuntimeSettings(tier.settings) }));
  if (value.administratorPolicy) settings.administratorPolicy = applyRuntimeSettings(value.administratorPolicy);
  return settings;
}
