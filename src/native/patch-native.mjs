import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { enableAotPreload, patchAotIdentities } from './aot-patches.mjs';

const [input, output, ...extra] = process.argv.slice(2);
if (!input || !output || extra.length || resolve(input) === resolve(output)) {
  throw new Error('Usage: bun patch.mjs <original-AOT-executable> <output-executable> (distinct paths)');
}
const { binary, version, replacements } = patchAotIdentities(readFileSync(input));
const runtime = join(dirname(fileURLToPath(import.meta.url)), '../runtime/aot-runtime.mjs');
writeFileSync(output, enableAotPreload(binary, runtime), { mode: 0o755, flag: 'wx' });
if (process.platform === 'darwin') {
  const result = spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--preserve-metadata=entitlements', output], { stdio: 'inherit' });
  if (result.error || result.status !== 0) {
    unlinkSync(output);
    throw new Error(`Cannot sign the patched AOT executable: ${result.error?.message || result.status}`);
  }
}
console.log(`[clawgod] Native AOT ${version}: 2 patches applied (${replacements} identity strings, 1 preload module).`);
