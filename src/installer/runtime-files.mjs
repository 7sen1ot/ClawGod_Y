export const payloads = [
  'install-runtime.mjs', 'runtime-files.mjs', 'import.mjs',
  'extract-natives.mjs', 'aot-patches.mjs', 'aot-runtime.mjs', 'native-options.mjs', 'aot-hooks.mjs', 'openai-proxy.mjs', 'cli.mjs',
  'startup-check.mjs', 'runtime-helpers.mjs', 'prompt-runtime.mjs', 'prompt-policy.mjs', 'settings.mjs',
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
  '.source-version', '.upstream-version', '.clawgod-version', '.upstream.tgz', 'source-backup.json', 'pathmap.json',
  'lean-settings.json', 'claude.fallback', 'claude.fallback.exe',
  'clawgod.native', 'clawgod.native.exe',
  'generated-probes.mjs', '.compiled-runtime',
  'uninstall.sh', 'uninstall.ps1', 'startup-check.log', 'probe-tools.log',
];

export const runtimeDirectories = ['bunfs', 'vendor', 'node_modules', 'bun-runtime'];
