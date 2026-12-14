import { readFileSync } from 'node:fs';

// Repository paths are independent of the installed runtime's public filenames.
export const runtimeSources = {
  'install-runtime.mjs': 'src/installer/install.mjs',
  'runtime-files.mjs': 'src/installer/manifest.mjs',
  'import.mjs': 'src/providers/import.mjs',
  'extract-natives.mjs': 'src/native/executable-reader.mjs',
  'aot-patches.mjs': 'src/native/aot-patches.mjs',
  'aot-runtime.mjs': 'src/runtime/preload.mjs',
  'native-options.mjs': 'src/runtime/native-bridge.mjs',
  'aot-hooks.mjs': 'src/runtime/plugin-hooks.mjs',
  'openai-proxy.mjs': 'src/providers/openai-proxy.mjs',
  'cli.mjs': 'src/runtime/cli.mjs',
  'startup-check.mjs': 'src/installer/startup-check.mjs',
  'runtime-helpers.mjs': 'src/providers/config.mjs',
  'prompt-runtime.mjs': 'src/prompts/assembly.mjs',
  'prompt-policy.mjs': 'src/prompts/policy.mjs',
  'settings.mjs': 'src/runtime/settings.mjs',
  'patch.mjs': 'src/native/patch.mjs',
  'npm-fetch.mjs': 'src/installer/packages.mjs',
  'system-prompt.md': 'src/runtime/system-prompt.md',
  'runtime-version.json': 'src/runtime/runtime-version.json',
  'uninstall.sh': 'src/installer/bootstrap/uninstall.sh',
  'uninstall.ps1': 'src/installer/bootstrap/uninstall.ps1',
};

const sources = new Map(Object.entries(runtimeSources).map(([name, path]) => [name, new URL('../' + path, import.meta.url)]));
const installedNames = new Map([...sources].map(([name, url]) => [url.href, name]));

export function readRuntimeSource(name) {
  const url = sources.get(name);
  const source = readFileSync(url, 'utf8');
  if (!name.endsWith('.mjs')) return source;
  // Only mapped relative file literals change; generated plugin-local files
  // and all other source text retain their existing runtime meaning.
  return source.replace(/(['"])(\.{1,2}\/[^'"\r\n]+)\1/g, (literal, quote, path) => {
    const installed = installedNames.get(new URL(path, url).href);
    return installed ? quote + './' + installed + quote : literal;
  });
}
