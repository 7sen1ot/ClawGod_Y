import { existsSync, readFileSync } from 'node:fs';

// One row per feature. A successful install alone is not evidence that a hook ran.
export function featureCoverage(facts, install, provider, terminal) {
  const rows = [];
  const add = (id, status, detail) => rows.push({ id, status, detail });
  const interactive = terminal === 'success' || terminal === 'failure';
  const missing = interactive ? 'Unverified' : 'Skipped';
  const patch = facts.patch;
  for (const [id, key] of [['identity', 'identity'], ['branding', 'branding'], ['prompt-cleanup', 'cleanup']]) {
    const written = patch?.[key] ?? 0, skipped = patch?.skipped?.[key] ?? 0;
    add(id, !written ? 'Unverified' : skipped ? 'Partial' : 'Applied',
      !patch ? 'No completed patch' : `${written} literals changed` + (skipped ? `, ${skipped} did not fit` : ''));
  }
  add('preload', facts.startup ? 'Verified' : patch ? 'Applied' : 'Unverified',
    facts.startup ? 'Runtime ready over IPC' : patch ? 'Module written, startup not confirmed' : 'No completed patch');
  if (install === 'failure' && facts.startup !== false) add('install', 'Failed', 'Native installation failed');
  if (install === 'success' && (!patch || facts.startup === undefined)) {
    add('coverage', 'Failed', 'Installation completed without patch or startup evidence');
  }

  if (facts.toolsLoadFailed) add('tool-registry', 'Failed', 'Registry module failed to load');
  else if (facts.tools) add('tool-registry', facts.readTool ? 'Verified' : 'Registered',
    `${facts.tools} registry entries` + (facts.readTool ? ', Read observed in request' : ', request not verified'));
  else add('tool-registry', 'Unverified', 'No registry entries observed');
  if (facts.sdkLoadFailed) add('sdk', 'Failed', 'SDK module failed to load');
  else if (facts.sdkCalled) add('sdk', 'Verified', 'SDK request hook invoked');
  else if (facts.sdk) add('sdk', 'Registered', 'SDK hook installed, no call observed');
  else add('sdk', 'Unverified', 'SDK hook not observed');
  if (facts.commandsLoadFailed) add('command-table', 'Failed', 'Command module failed to load');
  else add('command-table', facts.commands ? 'Verified' : 'Unverified',
    facts.commands ? `${facts.commands} commands enumerated` : 'No commands observed');
  for (const [event, key] of [['model.complete', 'model'], ['ui.render', 'ui']]) {
    if (facts[event + '.triggered']) add(event, 'Verified', 'Native callback invoked');
    else if (facts[event + '.registered']) add(event, 'Registered', 'Loaded by native worker, no callback observed');
    else add(event, missing, facts.declared?.[key] ? 'Declared in startup probe only' : 'No registration observed');
  }

  const check = (id, result, detail, unavailable = missing) =>
    add(id, result === true ? 'Verified' : result === false ? 'Failed' : unavailable, detail);
  const outcome = step => step === 'success' ? true : step === 'failure' ? false : undefined;
  check('startup', facts.startup, 'Version label and runtime initialization', 'Unverified');
  check('provider', outcome(provider), 'Provider preserved, no listener on version probe', 'Skipped');
  check('terminal', outcome(terminal), 'ClawGod_Y header, input, loopback response and rendering', 'Skipped');
  check('prompt-injection', facts.promptFailed ? false : facts.prompt, 'One application prompt in a new Messages request');
  check('aide', facts.identityFailed ? false : facts.aide, 'Aide declaration without a competing upstream identity');
  check('filesystem', facts.filesystem, 'Test transcript redirected to application state');
  check('session-resume', facts.resume, 'Both turns observed after --continue');
  return rows;
}

export function formatCoverage(rows, patch) {
  const line = '─'.repeat(60);
  const totals = new Map(['Verified', 'Applied', 'Registered', 'Partial', 'Skipped', 'Unverified', 'Failed'].map(key => [key, 0]));
  const lines = [line, `ClawGod_Y — AOT Feature Coverage · ${process.platform} ${process.arch}`];
  if (patch) lines.push(`Upstream ${patch.version} · ${patch.replacements} distinct text edits (categories may overlap)`);
  for (const { id, status, detail } of rows) {
    if (id === 'identity') lines.push('', 'Native patches');
    if (id === 'tool-registry') lines.push('', 'Runtime hooks and registries');
    if (id === 'model.complete') lines.push('', 'Event hooks');
    if (id === 'startup') lines.push('', 'Functional verification');
    lines.push(`${status.padEnd(10)} [${id}] ${detail}`);
    totals.set(status, (totals.get(status) ?? 0) + 1);
  }
  lines.push(line, 'Result: ' + [...totals].map(([status, count]) => count + ' ' + status.toLowerCase()).join(', '));
  const pending = rows.filter(row => ['Partial', 'Unverified', 'Registered'].includes(row.status));
  if (pending.length) lines.push('Not fully verified: ' + pending.map(row => row.id).join(', '));
  return lines.join('\n');
}

if (import.meta.main) {
  const file = process.env.CLAWGOD_CI_COVERAGE;
  const facts = {};
  if (file && existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (line) Object.assign(facts, JSON.parse(line));
    }
  }
  const rows = featureCoverage(facts, ...process.argv.slice(2));
  console.log(formatCoverage(rows, facts.patch));
  if (rows.some(row => row.status === 'Failed')) process.exitCode = 1;
}
