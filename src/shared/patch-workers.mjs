// Per-file patch procedures (regex patches match per shard) and the executors
// that schedule them: in-process on this thread, or on worker threads that each
// own one shard of the graph. Workers print nothing; every result and failure
// returns to patch.mjs, which owns the log lines and the abort path.
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { availableParallelism, freemem, totalmem } from 'node:os';
import { dirname, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AST_PATCH_IDS, scanAstPatches } from './ast-patches.mjs';
import { applyAstEdits, getCachedPatchContext, getPatchNodeIndex, hasPatchAnchors, parsePatchSource,
  releaseAllPatchSources, releasePatchContexts, releasePatchSource } from './ast-helpers.mjs';
import { scanPentestPatches, scanFinalPolicyEdits, scanFinalBrandingEdits,
  findAppliedPromptHooks } from './pentest-patches.mjs';
import { createRuntimeGraphAnalysis, runPruneJob } from './pentest-pruner.mjs';
import { PATCH_RULES } from './patch-registry.mjs';

// Source text travels with the job, so summaries and scan records omit it.
const withoutCode = ({ code, ...rest }) => rest;
// Scan workers share the immutable graph and decode files only when read.
const shareFiles = files => {
  const ranges = [];
  let size = 0;
  for (const [name, code] of Object.entries(files)) {
    const length = code.length * 2;
    ranges.push([name, size, length]);
    size += length;
  }
  const buffer = new SharedArrayBuffer(size), bytes = Buffer.from(buffer);
  for (const [name, start, length] of ranges) bytes.write(files[name], start, length, 'utf16le');
  return { buffer, ranges };
};

const readFiles = ({ buffer, ranges }) => {
  const files = {}, bytes = Buffer.from(buffer);
  for (const [name, start, length] of ranges) Object.defineProperty(files, name, {
    enumerable: true, configurable: true,
    get() {
      const code = bytes.toString('utf16le', start, start + length);
      delete files[name];
      return files[name] = code;
    },
    set(code) { delete files[name]; files[name] = code; },
  });
  return files;
};

const createRuntime = ({ files, sources, names, shard }, analysis) => {
  files ??= sources && readFiles(sources);
  return { files, shard, promptScans: new Map(),
    analysis: analysis ?? createRuntimeGraphAnalysis(files ?? Object.fromEntries((names ?? []).map(name => [name, '']))),
  };
};

const readContext = (files, name) => {
  const content = files[name];
  if (content === undefined) return;
  return getCachedPatchContext(content, name, specifier => {
    if (typeof specifier !== 'string') return;
    const target = specifier.startsWith('file:') ? fileURLToPath(specifier) :
      resolvePath(dirname(name), specifier.replaceAll('\\', sep));
    return readContext(files, target);
  });
};

// One graph file: the upstream AST patches, the pentest scanners, and when
// captured the summary the pruner starts from (parsing files no scanner read).
function scan({ files, promptScans, analysis }, { file, capture }) {
  const content = files[file];
  let tree;
  const readTree = () => tree ??= parsePatchSource(content);
  const result = scanAstPatches(content, readTree, () => readContext(files, file));
  const upstreamRanges = [];
  for (const id of AST_PATCH_IDS) {
    for (const m of result[id].matches) upstreamRanges.push([m.start, m.end]);
    upstreamRanges.push(...result[id].protected);
  }
  const pentest = scanPentestPatches(content, upstreamRanges, readTree, promptScans);
  let summary;
  if (capture) {
    analysis.capture(content, file, tree);
    summary = withoutCode(analysis.inspect(content, file));
  }
  const record = promptScans.get(content);
  return { file, result, pentest, summary, record: record && withoutCode(record) };
}

// A rewritten source: parsed again for syntax, then summarized for the pruner
// when one is kept (dry-run and verify only need the syntax check).
function summarize({ analysis }, { file, content, capture }) {
  const tree = parsePatchSource(content);
  if (!capture) return { file };
  analysis.capture(content, file, tree);
  return { file, summary: withoutCode(analysis.inspect(content, file)) };
}

// One regex patch over a shard's files, in file order. A thread's copy of the
// graph lags behind the caller's, so the files rewritten since the previous
// patch travel with the job. Each match travels as its captures, index and
// rule: a RegExp result would carry the whole file as `input`, and a replacer
// is a function.
function match({ files, shard }, { patch, changed }) {
  Object.assign(files, changed);
  const p = PATCH_RULES.find(entry => entry.id === patch);
  const rules = [p, ...(p.fallbacks ?? [])];
  const out = [];
  for (const fname of shard) {
    const content = files[fname];
    const accepted = [];
    let nodes;
    const syntaxMatch = (match, type) => {
      nodes ??= getPatchNodeIndex(content);
      const types = Array.isArray(type) ? type : [type];
      return nodes.get(match.index)?.some(node =>
        types.includes(node.type) && node.end === match.index + match[0].length);
    };
    for (const [index, rule] of rules.entries()) {
      if (rule.literal && !content.includes(rule.literal)) continue;
      for (const match of content.matchAll(rule.pattern)) {
        if (!match[0].length) continue;
        if (p.validate && !p.validate(match[0], content, match.index)) continue;
        if (index && (!rule.nodeType || !syntaxMatch(match, rule.nodeType))) continue;
        if (index) {
          const end = match.index + match[0].length;
          const overlaps = accepted.filter(other => match.index < other.index + other[0].length && other.index < end);
          // A validated fallback may cover more of the target than the primary regex.
          if (overlaps.some(other => other.strategy !== 'regex' ||
              match.index > other.index || end < other.index + other[0].length ||
              match[0].length === other[0].length)) continue;
          for (const other of overlaps) accepted.splice(accepted.indexOf(other), 1);
        }
        match.rule = index;
        match.strategy = index ? 'regex-fallback' : 'regex';
        accepted.push(match);
      }
    }
    if (accepted.length) out.push({ file: fname,
      matches: accepted.sort((a, b) => a.index - b.index).map(m => ({ index: m.index, rule: m.rule, strategy: m.strategy, groups: Array.from(m) })) });
  }
  return out;
}

// Whether any of a shard's current sources still carries an anchor.
function anchors({ files, shard }, { anchors, changed }) {
  Object.assign(files, changed);
  return shard.some(file => hasPatchAnchors(files[file], [anchors]));
}

// Final policy and branding cleanup of one source, then the required-hook
// audit of the surviving prompt modules.
export function finalize({ promptScans }, { content, promptSource, record, verify }) {
  if (record) promptScans.set(content, record);
  let next = content, finalized = false, audit = promptSource;
  if (!verify) {
    try {
      // Structural edits and pruning can reintroduce host prose. Finish policy
      // cleanup first so it cannot hide branding edits in the same template.
      for (const scan of [scanFinalPolicyEdits, scanFinalBrandingEdits]) {
        const edits = scan(next, promptScans);
        if (edits === null) continue;
        audit = true;
        if (!edits.length) continue;
        const previous = next;
        next = applyAstEdits(next, edits);
        parsePatchSource(next);
        releasePatchSource(previous);
        finalized = true;
      }
    } catch (error) {
      throw Object.assign(new Error(error?.message ?? String(error)), { stage: 'cleanup' });
    }
  }
  const hooks = [];
  if (audit) {
    try { hooks.push(...findAppliedPromptHooks(next, undefined, promptScans)); }
    catch (error) {
      throw Object.assign(new Error(error?.message ?? String(error)), { stage: 'verify' });
    }
  }
  return { content: finalized ? next : undefined, finalized, hooks };
}

// A prune step for one file. Folds carry the constants and exports of their
// fixpoint iteration; a thread receives that snapshot once, not per job.
const pruneAs = kind => (runtime, job) => {
  const value = runPruneJob(runtime.analysis, kind, { ...runtime.pruneState, ...job });
  if (kind === 'summary') return withoutCode(value);
  if (value === undefined) return;
  return { code: value, summary: withoutCode(runtime.analysis.inspect(value, job.name)) };
};

const handlers = { scan, summarize, match, anchors, finalize, release: releasePatchContexts,
  pruneState: (runtime, state) => { runtime.pruneState = state; },
  fold: pruneAs('fold'), prune: pruneAs('prune'), summary: pruneAs('summary') };

// Small graphs stay in-process; each phase caps its own concurrency.
export function workerCount(fileCount, limit = 4) {
  const memoryLimit = Math.floor(Math.min(freemem(), totalmem() / 2) / (1024 * 1024 * 1024));
  return Math.max(1, Math.min(limit, availableParallelism(), memoryLimit, Math.ceil(fileCount / 32)));
}

// Assign largest files to the lightest shard, keeping each file on the same
// worker throughout a phase so its tree and analysis can be reused.
export function createShards(files, count) {
  const shards = new Map();
  const sizes = Array(count).fill(0);
  for (const name of Object.keys(files).sort((a, b) => files[b].length - files[a].length)) {
    let shard = 0;
    for (let index = 1; index < count; index++) if (sizes[index] < sizes[shard]) shard = index;
    shards.set(name, shard);
    sizes[shard] += Math.max(1, files[name].length);
  }
  return name => shards.get(name) ?? 0;
}

// Both executors resolve to one result per job, in job order, and reject a
// failed job with its error plus the job index, so the caller can name the file.
function createLocalExecutor(runtime) {
  return {
    size: 1,
    map: async (kind, jobs) => {
      const results = [];
      for (const [index, job] of jobs.entries()) {
        try { results.push(handlers[kind](runtime, job)); }
        catch (error) { throw Object.assign(new Error(error?.message ?? String(error)), { index, stage: error?.stage }); }
      }
      return results;
    },
    close: async () => {
      runtime.analysis.forget();
      runtime.promptScans.clear();
      releaseAllPatchSources();
    },
  };
}

function createThreadExecutor(count, init) {
  const states = [];
  for (let shard = 0; shard < count; shard++) {
    const state = { worker: new Worker(fileURLToPath(import.meta.url)), failure: undefined, closed: false, receive: undefined, abort: undefined };
    state.ready = new Promise((resolve, reject) => {
      const crash = error => { state.failure ??= error; reject(error); state.abort?.(error); };
      state.worker.on('message', message => 'ready' in message
        ? (message.ready ? resolve() : crash(new Error(message.error)))
        : state.receive?.(message));
      state.worker.on('error', crash);
      state.worker.on('exit', () => { if (!state.closed) crash(new Error('A patch worker exited unexpectedly')); });
    });
    state.worker.postMessage({ init: init(shard) });
    // A crash before the first job is reported by map(), not as an unhandled rejection.
    state.ready.catch(() => {});
    states.push(state);
  }
  return {
    size: count,
    map: async (kind, jobs) => {
      await Promise.all(states.map(state => state.ready));
      const failure = states.find(state => state.failure);
      if (failure) throw failure.failure;
      const batches = Array.from({ length: count }, () => []);
      jobs.forEach((job, index) => batches[job.shard % count].push({ index, kind, job }));
      const results = new Array(jobs.length), errors = [];
      await Promise.all(batches.map((batch, shard) => new Promise((resolve, reject) => {
        const state = states[shard];
        if (!batch.length) return resolve();
        // Clone only the active job into this worker; the rest stay on the caller.
        let next = 0;
        const sendNext = () => {
          if (next === batch.length) { state.receive = state.abort = undefined; resolve(); return; }
          try { state.worker.postMessage(batch[next++]); }
          catch (error) { state.abort(error); }
        };
        state.receive = message => {
          if (message.ok) results[message.index] = message.value;
          else errors.push(message);
          sendNext();
        };
        state.abort = error => { state.receive = state.abort = undefined; reject(error); };
        sendNext();
      })));
      if (errors.length) {
        errors.sort((left, right) => left.index - right.index);
        throw Object.assign(new Error(errors[0].error.message), { index: errors[0].index, stage: errors[0].error.stage });
      }
      return results;
    },
    close: async () => {
      await Promise.all(states.map(async state => { state.closed = true; await state.worker.terminate(); }));
      releaseAllPatchSources();
    },
  };
}

// `init(shard)` says what a thread of that shard needs for its phase: the scan
// takes the whole graph plus the files it matches regex patches for, the prune
// and the final pass only the file names. `analysis` is only read by the
// in-process executor, which shares the caller's summaries.
export function createExecutor(count, init, analysis) {
  if (count === 1) return createLocalExecutor(createRuntime(init(0), analysis));
  let sources;
  return createThreadExecutor(count, shard => {
    const { files, ...rest } = init(shard);
    if (!files) return rest;
    sources ??= shareFiles(files);
    return { ...rest, sources };
  });
}

// Adapt a pool to the pruner's runner: jobs follow their file's shard, and a
// fold's shared constants and exports snapshot is sent to each thread once.
export function createPruneRunner(pool, shardOf) {
  return async (kind, jobs) => {
    if (kind === 'fold' && pool.size > 1 && jobs.length) {
      const { constants, exports } = jobs[0];
      const targets = new Map();
      for (const job of jobs) {
        const shard = shardOf(job.name);
        if (!targets.has(shard)) targets.set(shard, new Set());
        for (const target of job.required ?? constants.keys()) targets.get(shard).add(target);
      }
      await pool.map('pruneState', [...targets].map(([shard, names]) => ({ shard,
        constants: new Map([...names].map(name => [name, constants.get(name)])),
        exports: new Map([...names].map(name => [name, exports.get(name)])),
      })));
      jobs = jobs.map(({ constants, exports, required, ...job }) => job);
    }
    return pool.map(kind, jobs.map(job => ({ ...job, shard: shardOf(job.name) })));
  };
}

if (!isMainThread) {
  let runtime;
  parentPort.on('message', async ({ index, init, kind, job }) => {
    try {
      if (init) runtime = createRuntime(init);
      else {
        const value = await handlers[kind](runtime, job);
        return parentPort.postMessage({ index, ok: true, value });
      }
      parentPort.postMessage({ ready: true });
    } catch (error) {
      runtime?.analysis.forget();
      releaseAllPatchSources();
      parentPort.postMessage(init ? { ready: false, error: error?.message ?? String(error) }
        : { index, ok: false, error: { message: error?.message ?? String(error), stage: error?.stage } });
    }
  });
}
