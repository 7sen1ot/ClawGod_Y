
import { upstreamPatches } from './patch-rules.mjs';
import { PENTEST_AST_PATCH_IDS, PENTEST_AST_META } from './pentest-scanners.mjs';
import { PENTEST_REQUIRED } from './pentest-patches.mjs';

// Execution and coverage use the original rule IDs and order, including rules
// that share one feature registration.
export const PATCH_RULES = upstreamPatches.concat(
  PENTEST_AST_PATCH_IDS.map(id => ({ id, name: PENTEST_AST_META[id], ast: true })),
);

const groups = [
  {
    id: 'session-paths',
    name: 'Keep session files in the ClawGod_Y directory',
    rules: ['session-project-paths', 'session-history-paths', 'session-state-paths'],
  },
  {
    id: 'instruction-files',
    name: 'Disable automatic user and project instruction loading',
    rules: ['instruction-files-off', 'agents-md-off'],
  },
  {
    id: 'growthbook-overrides',
    name: 'GrowthBook environment and configuration overrides',
    rules: ['growthbook-env-overrides-graph', 'growthbook-config-overrides-graph'],
  },
  {
    id: 'computer-use',
    name: 'Computer Use enablement',
    rules: ['computer-use-sub', 'computer-use-default', 'computer-use-gate-semantic', 'computer-use-gate'],
  },
  {
    id: 'ultrareview',
    name: 'Ultrareview command and gate enablement',
    rules: ['ultrareview-command', 'ultrareview-gate'],
  },
  {
    id: 'classifier-overrides',
    name: 'Auto-mode classifier timeout, model and retries overrides',
    rules: ['classifier-timeout', 'classifier-model', 'classifier-retries'],
  },
  {
    id: 'application-branding',
    name: 'ClawGod_Y startup header and application branding',
    rules: ['cli-header-label', 'cli-branding'],
  },
  {
    id: 'pentest-prompt-source',
    name: 'Replace built-in application prompt sections while preserving runtime context',
    rules: ['pentest-prompt-identity', 'pentest-prompt-base', 'pentest-prompt-defaults',
      'pentest-prompt-sections', 'pentest-prompt-model-guidance', 'pentest-prompt-context'],
  },
  {
    id: 'pentest-prompt-lifecycle',
    name: 'Normalize prompt prefixes, compact summaries and resumed snapshots',
    rules: ['pentest-prompt-prefix', 'pentest-prompt-summary', 'pentest-prompt-snapshot'],
  },
];

// Keep registrations in source order without regrouping the execution list.
export const PATCHES = PATCH_RULES.flatMap(rule => {
  const group = groups.find(group => group.rules.includes(rule.id));
  if (!group) return [{ id: rule.id, name: rule.name, rules: [rule] }];
  if (group.rules[0] !== rule.id) return [];
  return [{ ...group, rules: group.rules.map(id => PATCH_RULES.find(rule => rule.id === id)) }];
});

// Installation and CI use the same boundary between required hooks and best-effort features.
export function isRequiredPatch(patch, promptRequired = true) {
  return patch.required === true || promptRequired && PENTEST_REQUIRED.has(patch.id);
}
