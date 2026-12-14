import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

export async function get(url, signal, redirects = 0) {
  if (redirects > 5) throw new Error('Too many redirects');
  const response = await fetch(url, { redirect: 'manual', signal });
  if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
    await response.body?.cancel();
    return get(new URL(response.headers.get('location'), url).href, signal, redirects + 1);
  }
  if (response.status !== 200) throw new Error(`HTTP ${response.status} for ${url.split('?')[0]}`);
  return response;
}

export async function downloadTarball(url) {
  const stalled = new AbortController();
  const signal = AbortSignal.any([stalled.signal, AbortSignal.timeout(15 * 60_000)]);
  const idle = setTimeout(() => stalled.abort(new Error('No download data for 30 seconds')), 30_000);
  let received = 0, total = '';
  const progress = setInterval(() => {
    console.log(`Downloading: ${(received / 1048576).toFixed(1)}${total} MiB`);
  }, 3000);
  try {
    const response = await get(url, signal);
    const length = Number(response.headers.get('content-length'));
    if (length > 0 && !response.headers.has('content-encoding')) total = ` / ${(length / 1048576).toFixed(1)}`;
    const body = response.body.pipeThrough(new TransformStream({
      transform(chunk, stream) {
        idle.refresh();
        received += chunk.byteLength;
        stream.enqueue(chunk);
      },
    }));
    return new Uint8Array(await new Response(body).arrayBuffer());
  } finally {
    clearTimeout(idle);
    clearInterval(progress);
  }
}

export async function resolvePackage(pkg, ver) {
  const meta = await (await get(`https://registry.npmjs.org/${pkg}/${ver}`, AbortSignal.timeout(30_000))).json();
  if (!/^\d+\.\d+\.\d+$/.test(meta.version) || !meta.dist?.tarball ||
      (ver !== 'latest' && ver !== 'stable' && meta.version !== ver)) throw new Error(`Invalid registry response for ${pkg}@${ver}`);
  return { pkg, version: meta.version, dist: meta.dist };
}

export async function fetchPackage({ pkg, version, dist }, outDir, cache) {
  // A new patch needs the original executable, never the already patched binary.
  const integrity = dist.integrity?.match(/^sha512-(\S+)$/)?.[1];
  const matches = data => createHash('sha512').update(data).digest('base64') === integrity;
  let tgz;
  if (cache && integrity && existsSync(cache)) {
    const saved = readFileSync(cache);
    if (matches(saved)) tgz = saved;
  }
  if (!tgz) {
    console.log(`Downloading ${pkg}@${version}`);
    tgz = await downloadTarball(dist.tarball);
    if (integrity && !matches(tgz)) throw new Error('Upstream package integrity check failed');
  } else console.log(`Using cached ${pkg}@${version}`);
  extractPackage(tgz, pkg, outDir);
  if (integrity && cache) writeFileSync(join(outDir, '.upstream.tgz'), tgz);
}

function extractPackage(tgz, pkg, outDir) {
  const buf = gunzipSync(tgz);
  // Only these regular files are consumed by the installers. Archive paths never select a destination.
  const binary = pkg.includes('-win32-') ? 'claude.exe' : 'claude';
  const wanted = new Set(['package.json', binary]);
  const files = new Map();
  let off = 0;
  while (off + 512 <= buf.length) {
    const name = buf.slice(off, off + 100).toString('utf8').replace(/\0+$/, '');
    if (!name) break;
    const sizeOct = buf.slice(off + 124, off + 136).toString('utf8').replace(/[\0\s]+$/, '');
    if (!/^[0-7]+$/.test(sizeOct)) throw new Error(`Invalid tar entry size: ${name}`);
    const size = parseInt(sizeOct, 8);
    const typeflag = String.fromCharCode(buf[off + 156]);
    off += 512;
    if (off + Math.ceil(size / 512) * 512 > buf.length) throw new Error(`Truncated tar entry: ${name}`);
    const leaf = name.slice('package/'.length);
    if (name.startsWith('package/') && wanted.has(leaf) && (typeflag === '0' || typeflag === '\0')) {
      if (files.has(leaf)) throw new Error(`Duplicate tar entry: ${name}`);
      files.set(leaf, buf.subarray(off, off + size));
    }
    off += Math.ceil(size / 512) * 512;
  }
  if (files.size !== wanted.size) throw new Error(`Tarball must contain package.json and ${binary}`);
  const directory = join(outDir, 'package');
  mkdirSync(outDir, { recursive: true });
  mkdirSync(directory);
  for (const [leaf, data] of files) writeFileSync(join(directory, leaf), data, { flag: 'wx' });
  console.log(`Extracted ${files.size} files`);
}

if (import.meta.main) {
  const [, , pkgSpec, outDir] = process.argv;
  const last = pkgSpec.lastIndexOf('@');
  const pkg = last > 0 ? pkgSpec.slice(0, last) : pkgSpec;
  const meta = await resolvePackage(pkg, last > 0 ? pkgSpec.slice(last + 1) : 'latest');
  await fetchPackage(meta, outDir);
  console.log(`VERSION=${meta.version}`);
}
