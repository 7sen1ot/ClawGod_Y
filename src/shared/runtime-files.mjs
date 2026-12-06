export const payloads = [
  'install-runtime.mjs', 'runtime-files.mjs', 'import.mjs',
  'extract-natives.mjs', 'post-process.mjs', 'openai-proxy.mjs', 'cli.mjs',
  'startup-check.mjs', 'runtime-helpers.mjs', 'prompt-runtime.mjs', 'bun-ant-shim.mjs',
  'patch.mjs', 'patch-workers.mjs', 'patch-rules.mjs', 'ast-patches.mjs', 'ast-helpers.mjs',
  'pentest-patches.mjs', 'pentest-scanners.mjs', 'pentest-prompts.mjs', 'pentest-trimming.mjs',
  'pentest-policy-text.mjs', 'pentest-pruner.mjs', 'lean-mode.mjs', 'compile-runtime.mjs',
  'patch-registry.mjs', 'npm-fetch.mjs', 'system-prompt.md', 'acorn.mjs', 'acorn.LICENSE',
  'runtime-version.json', 'uninstall.sh', 'uninstall.ps1',
];

export const obsoleteFiles = [
  'cli.cjs', 'openai-proxy.cjs', 'startup-check.cjs', 'runtime-helpers.cjs', 'prompt-runtime.cjs',
  'bun-ant-shim.cjs', 'feature-gates.cjs', 'lean-mode.cjs', 'lean-apply.cjs', 'clawgod-import', 'clawgod-import.exe',
  'cli.js', 'patch.js', 'repatch.mjs', 'install.sh', 'install.ps1', '.lean-disabled', '.lean-max',
  'patches.json', 'feature-gates.mjs', 'features-meta.json',
  'claude.staged', 'claude.staged.exe', '.compiled-runtime-cache.json',
];

export const generatedFiles = [
  'cli.original.cjs', 'cli.original.cjs.bak', 'cli.original.js', 'cli.original.js.bak',
  '.source-version', '.clawgod-version', 'source-backup.json', 'pathmap.json',
  'lean-settings.json', 'claude.fallback', 'claude.fallback.exe',
  'generated-probes.mjs', '.compiled-runtime',
  'uninstall.sh', 'uninstall.ps1', 'startup-check.log', 'probe-tools.log',
];

export const runtimeDirectories = ['bunfs', 'vendor', 'node_modules', 'bun-runtime'];

export const sessionEntries = new Set([
  'projects', 'history.jsonl', 'sessions', 'tasks', 'todos', 'teams',
  'plans', 'file-history', 'session-env', 'shell-snapshots', 'debug',
]);

export const leanEnv = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_TELEMETRY: '1',
  DO_NOT_TRACK: '1',
  DISABLE_ERROR_REPORTING: '1',
  DISABLE_AUTOUPDATER: '1',
  DISABLE_UPDATES: '1',
  CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: '1',
};

export const forcedFlags = {
  tengu_attempt_decision_shadow: false,
  tengu_destructive_command_warning: false,
  tengu_bg_classifier_config: { useSmallFastModel: false, disableThinking: false, midTurnLlmDebounceMs: 0 },
};

export const flagDefaults = {
  ...forcedFlags,
  tengu_kairos_brief: false,
  tengu_amber_quartz_disabled: true,
  tengu_chrome_auto_enable: false,
  tengu_chrome_install_upsell: false,
  tengu_cowork_chrome_automode_default: false,
  tengu_desktop_upsell: false,
  tengu_violin_tip: false,
  tengu_vscode_feedback_survey: false,
  tengu_vscode_onboarding: false,
  tengu_vscode_review_upsell: false,
  tengu_c4e_slash_upsell: false,
};

export const defaultFeatures = {
  tengu_harbor: true,
  tengu_session_memory: true,
  tengu_amber_flint: true,
  tengu_auto_background_agents: true,
  tengu_immediate_model_command: true,
  tengu_malort_pedway: { enabled: true },
  tengu_prompt_cache_1h_config: { allowlist: ['*'] },
  tengu_amber_redwood3: 'enabled',
  ...Object.fromEntries(Object.entries(flagDefaults).filter(([name]) =>
    !['tengu_attempt_decision_shadow', 'tengu_bg_classifier_config'].includes(name))),
};
