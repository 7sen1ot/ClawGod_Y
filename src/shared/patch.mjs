import { readFileSync, writeFileSync, existsSync, readdirSync, renameSync, unlinkSync } from 'fs';
import { join, dirname, relative, resolve as resolvePath, sep } from 'path';
import { fileURLToPath } from 'url';
import { AST_PATCH_IDS } from './ast-patches.mjs';
import { applyAstEdits, hasPatchAnchors, releasePatchSource } from './ast-helpers.mjs';
import { PENTEST_AST_PATCH_IDS, PENTEST_REQUIRED, PROMPT_AUDIT_IDS } from './pentest-patches.mjs';
import { createRuntimeGraphAnalysis, pruneRuntimeGraph } from './pentest-pruner.mjs';
import { PATCHES, PATCH_RULES as patches, isRequiredPatch } from './patch-registry.mjs';
import { createExecutor, createPruneRunner, createShards, finalize, workerCount } from './patch-workers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TARGET = join(__dirname, 'cli.original.cjs');
const CLEAN_SOURCE = join(__dirname, 'source-backup.json');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const verify = args.includes('--verify');
const revert = args.includes('--revert');
const captureCleanSource = args.includes('--capture-clean-source');
const captureAndApply = args.includes('--capture-and-apply');
const promptRequired = existsSync(join(__dirname, 'system-prompt.md'));

if (captureAndApply && (captureCleanSource || dryRun || verify || revert)) {
  console.error('--capture-and-apply cannot be combined with other patch modes');
  process.exit(1);
}

(function validateRegistry() {
  const errs = [];
  const byId = new Map();
  for (const p of patches) {
    if (!p.id) errs.push(`patch without id: ${p.name}`);
    else if (byId.has(p.id)) errs.push(`duplicate patch id: ${p.id}`);
    else byId.set(p.id, p);
  }
  const scannerIds = new Set([...AST_PATCH_IDS, ...PENTEST_AST_PATCH_IDS]);
  for (const id of scannerIds) {
    if (!byId.get(id)?.ast) errs.push(`AST scanner '${id}' has no registered AST patch`);
  }
  for (const p of patches) {
    if (p.ast && !scannerIds.has(p.id)) errs.push(`AST patch '${p.id}' has no scanner`);
  }
  if (errs.length > 0) {
    console.error('❌ Feature registry invalid:');
    for (const e of errs) console.error('   -', e);
    process.exit(1);
  }
})();

const GRAPH_DIR = join(__dirname, 'bunfs');
const sourcePaths = new Set([TARGET]);
const pathMapFile = join(__dirname, 'pathmap.json');
const pathMap = existsSync(pathMapFile) ? JSON.parse(readFileSync(pathMapFile, 'utf8')) : null;
if (!pathMap || Object.values(pathMap).some(entry =>
  !entry || typeof entry.path !== 'string' || typeof entry.loader !== 'string')) {
  console.error('Embedded loader metadata is missing. Rerun the current installer to re-extract this Claude version.');
  process.exit(1);
}
for (const { path, loader } of Object.values(pathMap)) {
  if (['js', 'jsx', 'ts', 'tsx'].includes(loader) && path.startsWith('bunfs/')) {
    sourcePaths.add(join(__dirname, path));
  }
}

if (revert && !existsSync(CLEAN_SOURCE)) {
  console.error('No complete clean-source backup. Reinstall the same Claude version to recover it.');
  process.exit(1);
}

if (!existsSync(TARGET)) {
  console.error('❌ Target not found:', TARGET);
  process.exit(1);
}
let files = { [TARGET]: readFileSync(TARGET, 'utf8') };
for (const name of sourcePaths) {
  if (name !== TARGET && existsSync(name)) files[name] = readFileSync(name, 'utf8');
}
const installedFiles = { ...files };

const version = (files[TARGET] || '').match(/Version:\s*([\d.]+)/)?.[1] || 'unknown';

if (captureCleanSource || captureAndApply) {
  const snapshot = { format: 1, version, files: Object.fromEntries(
    Object.entries(files).map(([name, content]) => [relative(__dirname, name).replaceAll('\\', '/'), content]),
  ) };
  const temporary = `${CLEAN_SOURCE}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(snapshot));
  renameSync(temporary, CLEAN_SOURCE);
  console.log(`Saved clean source: ${Object.keys(files).length} files (v${version})`);
  if (captureCleanSource) process.exit(0);
}

if (!captureAndApply && existsSync(CLEAN_SOURCE) && !verify) {
  try {
    const snapshot = JSON.parse(readFileSync(CLEAN_SOURCE, 'utf8'));
    const sourceFiles = Object.fromEntries(Object.entries(snapshot.files ?? {})
      .filter(([name]) => sourcePaths.has(join(__dirname, name))));
    const names = Object.keys(files).map(name => relative(__dirname, name).replaceAll('\\', '/'));
    const snapshotNames = Object.keys(sourceFiles);
    if (snapshot.format !== 1 || snapshot.version !== version ||
        !snapshot.files || typeof snapshot.files !== 'object' ||
        !snapshotNames.includes('cli.original.cjs') ||
        !names.every(name => Object.hasOwn(sourceFiles, name)) ||
        !snapshotNames.every(name => typeof sourceFiles[name] === 'string')) {
      throw new Error('version or file set does not match the installed source');
    }
    files = Object.fromEntries(snapshotNames.map(name => [join(__dirname, name), sourceFiles[name]]));
    console.log(`Using clean source backup: ${snapshotNames.length} files (v${version})`);
  } catch (error) {
    console.error(`Invalid clean-source backup: ${error.message}. Reinstall Claude ${version} with the current installer.`);
    process.exit(1);
  }
}
if (revert) {
  if (existsSync(join(__dirname, '.compiled-runtime'))) unlinkSync(join(__dirname, '.compiled-runtime'));
  for (const [name, content] of Object.entries(files)) writeFileSync(name, content, 'utf8');
  console.log('Reverted all source files from clean backup');
  process.exit(0);
}

const originalFiles = { ...files };
const graphAnalysis = !dryRun && !verify ? createRuntimeGraphAnalysis(originalFiles) : null;
// Per-file work runs on worker threads, in one pool per phase so that an idle
// phase holds no memory; a single shard keeps it in this thread.
const count = workerCount(Object.keys(files).length);
const shardOf = createShards(files, count);
const shardFiles = Array.from({ length: count }, () => []);
for (const file of Object.keys(files)) shardFiles[shardOf(file)].push(file);
const promptScans = new Map();

console.log(`\n${'═'.repeat(55)}`);
console.log(`  ClawGod_Y (universal)`);
console.log(`  Target: cli.original.cjs (v${version}) [graph: ${Object.keys(files).length} files]`);
console.log(`  Mode: ${dryRun ? 'DRY RUN' : verify ? 'VERIFY' : 'APPLY'} (best-effort features, required bundled prompt)`);
console.log(`  Registry: ${PATCHES.length} feature patches, ${patches.length} internal rules`);
console.log(`${'═'.repeat(55)}\n`);

let applied = 0, failed = 0;
const unverified = new Set();
const skips = { covered: 0, stale: 0, unverified: 0, pending: 0, unchanged: 0 };
const appliedIds = new Set();

const astMatches = new Map([...AST_PATCH_IDS, ...PENTEST_AST_PATCH_IDS].map(id => [id, []]));
const astPresent = new Set();
const astPatched = new Set();
const astSkipped = new Map();
const astEdits = new Map();
const promptSourcePaths = new Set();
// The scan reads the whole graph; its pool stays open for the AST flush and
// for matching the regex patches.
const scanners = createExecutor(count, shard => ({ files, shard: shardFiles[shard] }), graphAnalysis);
try {
  const scanned = await scanners.map('scan', Object.keys(files).map(file => ({ shard: shardOf(file), file, capture: !!graphAnalysis })));
  for (const { file, result, pentest, summary, record } of scanned) {
    const content = files[file];
    if (summary) graphAnalysis.remember(files[file], summary);
    if (record) promptScans.set(content, { ...record, code: content });
    for (const scan of [result, pentest]) {
      for (const [id, found] of Object.entries(scan)) {
        const matches = found.fallbackMatches?.length ? [...found.matches, ...found.fallbackMatches] : found.matches;
        if (PROMPT_AUDIT_IDS.has(id) && (found.present || found.patched || matches.length || found.skipped)) {
          promptSourcePaths.add(file);
        }
        if (found.present || found.fallbackMatches?.length) astPresent.add(id);
        if (found.patched) astPatched.add(id);
        if (found.skipped) astSkipped.set(id, (astSkipped.get(id) ?? 0) + found.skipped);
        if (matches.length) astMatches.get(id).push({ file, content, matches });
      }
    }
  }
  await scanners.map('release', Array.from({ length: scanners.size }, (_, shard) => ({ shard })));
} catch (error) {
  console.error(`AST scan failed: ${error.message}. Source files were not changed.`);
  process.exit(1);
}

// A regex patch matches over the pool's shards, one job per shard, and a patch
// that matched nothing looks for its anchors the same way. A thread's copy of
// the graph lags behind this one's, so the files rewritten since the previous
// job travel with it.
const stale = Array.from({ length: count }, () => ({}));
const regexChanged = new Set();
const overShards = async (kind, job) => {
  const found = await scanners.map(kind, stale.map((changed, shard) => ({ shard, ...job, changed })));
  found.forEach((_, shard) => { stale[shard] = {}; });
  return found;
};
const collectMatches = async p => {
  const rules = [p, ...(p.fallbacks ?? [])];
  return (await overShards('match', { patch: p.id })).flat().map(({ file, matches }) => ({ file, content: files[file],
    matches: matches.map(({ index, rule, strategy, groups }) =>
      Object.assign(groups, { index, strategy, replacer: rules[rule].replacer ?? p.replacer })) }));
};
// Whether any current source still carries one of the anchors.
const hasAnchor = async anchors => (await overShards('anchors', { anchors })).some(Boolean);

let astFlushed = false;
for (const p of [...patches.filter(p => p.ast), ...patches.filter(p => !p.ast)]) {
  if (!p.ast && !astFlushed) {
    try {
      const rewritten = [];
      for (const [file, edits] of astEdits) {
        files[file] = applyAstEdits(files[file], edits);
        stale[shardOf(file)][file] = files[file];
        rewritten.push({ shard: shardOf(file), file, content: files[file], capture: !!graphAnalysis });
      }
      for (const { file, summary } of await scanners.map('summarize', rewritten)) graphAnalysis?.remember(files[file], summary);
    } catch (error) {
      console.error(`AST rewrite failed: ${error.message}. Source files were not changed.`);
      process.exit(1);
    }
    astFlushed = true;
  }
  const fileMatches = p.ast ? astMatches.get(p.id) : await collectMatches(p);
  let fileChangedCount = 0;
  const strategies = new Map();

  if (fileMatches.length === 0) {
    if (p.appliedSentinel && Object.values(files).some(content => content.includes(p.appliedSentinel))) {
      console.log(`  ✅ [${p.id}] ${p.name} (already applied, patch marker present)`);
      applied++;
      appliedIds.add(p.id);
      continue;
    }
    if (p.ast && astPatched.has(p.id) && !astPresent.has(p.id)) {
      console.log(`  ✅ [${p.id}] ${p.name} (already applied, AST patch marker present)`);
      applied++;
      appliedIds.add(p.id);
      continue;
    }
    if (isRequiredPatch(p, promptRequired)) {
      console.log(`  ❌ [${p.id}] ${p.name} (required runtime hook did not match — upstream runtime changed)`);
      failed++;
      continue;
    }
    const sentinels = p.ast ? [p.id] :
      (Array.isArray(p.sentinel) ? p.sentinel : [p.sentinel])
        .filter(s => typeof s === 'string' && s.length > 0);
    const anchorPresent = p.ast ? astPresent.has(p.id) : sentinels.length > 0 && await hasAnchor(sentinels);
    const coveringRule = p.coveredBy?.find(id => appliedIds.has(id));
    // A text rule is covered only when its original anchor was removed.
    if (coveringRule && (p.sentinel === undefined || !anchorPresent &&
        sentinels.length > 0 && Object.entries(originalFiles).some(([file, content]) =>
          files[file] !== content && hasPatchAnchors(content, [sentinels])))) {
      console.log(`  ⏭  [${p.id}] ${p.name} (covered by applied rule: ${coveringRule})`);
      skips.covered++;
      continue;
    }
    // A missing match does not prove that an optional feature is absent upstream.
    if (p.sentinel !== undefined || (p.ast && anchorPresent)) {
      if (anchorPresent) {
        const detail = sentinels.map((s) => JSON.stringify(s)).join(', ');
        console.log(`  ⚠️  [${p.id}] ${p.name} — ${p.ast ? 'AST matcher' : 'regex'} stale, sentinel still in source: ${detail} (skipped, upstream behavior kept)`);
        skips.stale++;
        unverified.add(p.id);
        continue;
      }
      console.log(`  ⏭  [${p.id}] ${p.name} (no matching anchor; application cannot be verified)`);
      skips.unverified++;
      unverified.add(p.id);
      continue;
    }
    console.log(`  ⚠️  [${p.id}] ${p.name} (0 matches, no sentinel — cannot verify)`);
    skips.unverified++;
    unverified.add(p.id);
    continue;
  }

  if (verify) {
    const totalMatches = fileMatches.reduce((total, fm) => total + fm.matches.length, 0);
    console.log(`  ⬚  [${p.id}] ${p.name} — ${totalMatches} match(es), not yet applied`);
    skips.pending++;
    continue;
  }

  let appliedFiles = 0;
  for (const fm of fileMatches) {
    let count = 0;
    const replacements = [];
    for (const m of fm.matches) {
      const original = p.ast ? fm.content.slice(m.start, m.end) : m[0];
      const replacement = p.ast ? m.replacement : m.replacer(m[0], ...m.slice(1));
      if (replacement !== original) {
        if (p.ast) {
          if (!astEdits.has(fm.file)) astEdits.set(fm.file, []);
          astEdits.get(fm.file).push(m);
        } else {
          replacements.push({ start: m.index, end: m.index + m[0].length, replacement });
        }
        count++;
        if (m.strategy && m.strategy !== 'ast' && m.strategy !== 'regex') {
          strategies.set(m.strategy, (strategies.get(m.strategy) ?? 0) + 1);
        }
      }
    }
    if (replacements.length) {
      files[fm.file] = applyAstEdits(fm.content, replacements);
      regexChanged.add(fm.file);
      stale[shardOf(fm.file)][fm.file] = files[fm.file];
      if (fm.content !== originalFiles[fm.file] && fm.content !== files[fm.file]) releasePatchSource(fm.content);
    }
    if (count > 0) appliedFiles++;
    fileChangedCount += count;
  }

  if (fileChangedCount > 0) {
    const skippedNote = astSkipped.get(p.id) ? `, ${astSkipped.get(p.id)} site(s) left unpatched` : '';
    console.log(`  ✅ [${p.id}] ${p.name} (${fileChangedCount} replacement${fileChangedCount > 1 ? 's' : ''} in ${appliedFiles} file${appliedFiles > 1 ? 's' : ''}${skippedNote})`);
    if (strategies.size) console.log(`     Fallbacks: ${[...strategies].map(([kind, count]) => `${count} ${kind}`).join(', ')}`);
    if (strategies.has('runtime-hook')) {
      console.warn(`     [${p.id}] Runtime fallback installed; boolean result and activation are checked at call time, not verified during patching.`);
      unverified.add(p.id);
      if (isRequiredPatch(p, promptRequired)) failed++;
    }
    if (astSkipped.get(p.id)) {
      console.warn(`  ⚠️  ${p.id}: ${astSkipped.get(p.id)} site(s) NOT patched — coverage is partial`);
      if (isRequiredPatch(p, promptRequired)) failed++;
      else unverified.add(p.id);
    }
    applied++;
    appliedIds.add(p.id);
  } else {
    console.log(`  ⏭  [${p.id}] ${p.name} (no change needed)`);
    skips.unchanged++;
  }
}

if (graphAnalysis && regexChanged.size) {
  try {
    const rewritten = [...regexChanged].map(file => ({ shard: shardOf(file), file, content: files[file], capture: true }));
    for (const { file, summary } of await scanners.map('summarize', rewritten)) graphAnalysis.remember(files[file], summary);
  } catch (error) {
    console.error(`Regex rewrite failed: ${error.message}. Source files were not changed.`);
    process.exit(1);
  }
}
astMatches.clear();
astEdits.clear();
await scanners.close();

console.log(`\n${'─'.repeat(55)}`);
const skipped = Object.values(skips).reduce((total, count) => total + count, 0);
console.log(`  Result: ${applied} applied, ${skipped} skipped, ${failed} failed`);
if (skipped) console.log('  Skipped by reason: ' + Object.entries(skips).filter(([, n]) => n).map(([reason, n]) => `${reason}=${n}`).join(', '));
if (unverified.size) {
  console.log(`  ⚠️  ${unverified.size} internal rule(s) have unverified or partial coverage. Unmatched sites keep upstream behavior.`);
}

if (failed > 0) {
  console.error('Patching failed; source files were not changed.');
  process.exit(1);
}

if (!dryRun && !verify && applied > 0) {
  const pruneCount = workerCount(Object.keys(files).length, 2);
  const pruneShardOf = createShards(files, pruneCount);
  const pruner = createExecutor(pruneCount, () => ({ names: Object.keys(files) }), graphAnalysis);
  try {
    // Every changed source is parsed by the pruner's refresh before it returns.
    const pruned = await pruneRuntimeGraph(files, originalFiles, graphAnalysis, createPruneRunner(pruner, pruneShardOf));
    const removedCount = Object.keys(files).length - Object.keys(pruned).length;
    files = pruned;
    if (removedCount > 0) {
      console.log(`  ✂️  Pruned: ${removedCount} unreachable chunk(s) (deleted after all sources are written)`);
    }
  } catch (error) {
    console.error(`Pentest prune failed: ${error.message}. Source files were not changed.`);
    process.exit(1);
  } finally { await pruner.close(); }
}

if (promptRequired && !dryRun) {
  const hooks = new Set();
  let finalized = false;
  // Audit every surviving prompt module, reusing exact-source scan results.
  const jobs = Object.entries(files).map(([file, content], index) => ({ index, file, content, verify,
    promptSource: promptSourcePaths.has(file), record: promptScans.get(content) }));
  const pending = [], finished = new Array(jobs.length);
  let finishers;
  try {
    for (const job of jobs) {
      const record = job.record;
      if (record && (!record.brandingCandidate || record.brandingEdits?.length === 0) &&
          (!record.anchored || !record.results['pentest-prompt-rewrite'].matches.length)) {
        try { finished[job.index] = finalize({ promptScans }, job); }
        catch (error) { throw Object.assign(error, { file: job.file }); }
      } else pending.push(job);
    }
    if (pending.length) {
      const finishCount = workerCount(pending.length, 2);
      const finishShardOf = createShards(Object.fromEntries(pending.map(job => [job.file, job.content])), finishCount);
      finishers = createExecutor(finishCount, () => ({}));
      const results = await finishers.map('finalize', pending.map(job => ({ ...job, shard: finishShardOf(job.file) })));
      for (const [index, result] of results.entries()) finished[pending[index].index] = result;
    }
  } catch (error) {
    const file = error.file ?? pending[error.index]?.file;
    const where = file ? relative(__dirname, file) : 'the graph';
    console.error(error.stage === 'verify'
      ? `Required application prompt verification failed in ${where}: ${error.message}; source files were not changed.`
      : `Application prompt cleanup failed in ${where}: ${error.message}; source files were not changed.`);
    process.exit(1);
  } finally { await finishers?.close(); }
  for (const [index, { content, finalized: changed, hooks: found }] of finished.entries()) {
    if (changed) files[jobs[index].file] = content;
    finalized ||= changed;
    for (const id of found) hooks.add(id);
  }
  if (finalized) applied++;
  const missing = [...PENTEST_REQUIRED].filter(id => !hooks.has(id));
  if (missing.length) {
    console.error(`Required application prompt hooks are missing after rewriting: ${missing.join(', ')}; source files were not changed.`);
    process.exit(1);
  }
}
promptScans.clear();

if (!dryRun && !verify && applied > 0) {
  const probeModules = Object.entries(files)
    .filter(([, content]) => content.includes('/*clawgod:runtime-table-probe*/'))
    .map(([name]) => relative(__dirname, name).replaceAll('\\', '/')).sort();
  const probeEntry = 'export async function loadProbes() {\n' + probeModules
    .map(name => `  await import(${JSON.stringify('./' + name)});`).join('\n') + '\n}\n';
  const staged = [];
  try {
    if (existsSync(join(__dirname, '.compiled-runtime'))) unlinkSync(join(__dirname, '.compiled-runtime'));
    const probePath = join(__dirname, 'generated-probes.mjs');
    const probeTmp = `${probePath}.clawgod-${process.pid}.tmp`;
    writeFileSync(probeTmp, probeEntry, 'utf8');
    staged.push([probeTmp, probePath]);
    for (const [fname, content] of Object.entries(files)) {
      if (content === installedFiles[fname]) continue;
      const tmp = `${fname}.clawgod-${process.pid}.tmp`;
      writeFileSync(tmp, content, 'utf8');
      staged.push([tmp, fname]);
    }
    for (const [tmp, fname] of staged) renameSync(tmp, fname);
  } catch (error) {
    for (const [tmp] of staged) { try { if (existsSync(tmp)) unlinkSync(tmp); } catch {} }
    console.error(`Writing patched sources failed: ${error.message}. Earlier file replacements may already be on disk.`);
    process.exit(1);
  }
  const stale = existsSync(GRAPH_DIR)
    ? readdirSync(GRAPH_DIR).filter(f => sourcePaths.has(join(GRAPH_DIR, f)))
    : [];
  for (const f of stale) {
    const full = join(GRAPH_DIR, f);
    if (!Object.hasOwn(files, full) && resolvePath(full).startsWith(resolvePath(GRAPH_DIR) + sep)) {
      try { unlinkSync(full); } catch {}
    }
  }
  console.log(`  📝 Written: ${staged.length} file(s), ${Object.keys(files).length - staged.length} unchanged (graph)`);
}

console.log(`${'═'.repeat(55)}\n`);
