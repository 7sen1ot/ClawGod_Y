// Prepatched mandatory hooks for fixtures that exercise other patch rules.
export const requiredRuntime = `
globalThis.fixtureRuntime = {
  projects: () => globalThis.__clawgodHelpers.sessionPath(/*clawgod:session-project-paths*/paths.join(root, 'projects')),
  history: () => globalThis.__clawgodHelpers.sessionPath(/*clawgod:session-history-paths*/paths.join(root, 'history.jsonl')),
  instructions: () => globalThis.__clawgodHelpers.instructionFileFilter(/*clawgod:instruction-files-off*/() => false),
};
`;
// Modules that patch.mjs imports, directly or through the registry and scanners.
export const patchFiles = [
  'patch.mjs', 'patch-workers.mjs', 'patch-rules.mjs', 'patch-registry.mjs', 'ast-patches.mjs', 'ast-helpers.mjs', 'acorn.mjs', 'pentest-patches.mjs',
  'pentest-scanners.mjs', 'pentest-prompts.mjs', 'pentest-trimming.mjs', 'pentest-policy-text.mjs', 'pentest-pruner.mjs', 'runtime-helpers.mjs', 'prompt-runtime.mjs', 'runtime-files.mjs',
];
