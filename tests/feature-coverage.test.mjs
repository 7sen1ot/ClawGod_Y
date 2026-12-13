import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { featureCoverage, formatCoverage } from './compat/feature-coverage.mjs';

const patch = { version: '2.1.346', replacements: 5, identity: 1, branding: 3, cleanup: 2, skipped: { cleanup: 1 } };
const statuses = rows => Object.fromEntries(rows.map(row => [row.id, row.status]));

test('coverage distinguishes text edits, registrations, live callbacks and unobserved behavior', () => {
  const rows = featureCoverage({
    patch, startup: true, sdk: true, tools: 4, readTool: true, declared: { model: true, ui: true },
    'ui.render.registered': true, 'ui.render.triggered': true, 'model.complete.registered': true,
  }, 'success', 'success', 'success');
  const result = statuses(rows);
  assert.equal(Object.keys(result).length, rows.length);
  assert.equal(result.identity, 'Applied');
  assert.equal(result['prompt-cleanup'], 'Partial');
  assert.equal(result.preload, 'Verified');
  assert.equal(result['tool-registry'], 'Verified');
  assert.equal(result.sdk, 'Registered');
  assert.equal(result['model.complete'], 'Registered');
  assert.equal(result['ui.render'], 'Verified');
  assert.equal(result['prompt-injection'], 'Unverified');
  const summary = formatCoverage(rows, patch);
  assert.match(summary, /5 distinct text edits/);
  assert.match(summary, /0 failed/);
  assert.match(summary, /Not fully verified: .*model\.complete/);
});

test('a written preload cannot mask startup failure and skipped jobs do not count as verified', () => {
  const result = statuses(featureCoverage({ patch, startup: false, toolsLoadFailed: true }, 'failure', 'skipped', 'skipped'));
  assert.equal(result.preload, 'Applied');
  assert.equal(result['tool-registry'], 'Failed');
  assert.equal(result.startup, 'Failed');
  assert.equal(result.terminal, 'Skipped');
  assert.equal(result['session-resume'], 'Skipped');
  assert.equal(statuses(featureCoverage({}, 'failure')).install, 'Failed');
  assert.equal(statuses(featureCoverage({}, 'success')).coverage, 'Failed');
});

test('a startup declaration alone cannot verify registration and errors take priority over earlier evidence', () => {
  const result = statuses(featureCoverage({
    patch, declared: { model: true }, startup: true, prompt: true, promptFailed: true, aide: true, identityFailed: true,
    sdk: true, sdkCalled: true, resume: false,
  }, 'success', 'success', 'success'));
  assert.equal(result['model.complete'], 'Unverified');
  assert.equal(result.sdk, 'Verified');
  assert.equal(result['prompt-injection'], 'Failed');
  assert.equal(result.aide, 'Failed');
  assert.equal(result['session-resume'], 'Failed');
});
