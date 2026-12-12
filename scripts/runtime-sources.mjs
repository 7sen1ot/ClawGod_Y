import { readFileSync } from 'node:fs';

// Repository paths are independent of the installed runtime's public filenames.
export const runtimeSources = {
  'install-runtime.mjs': 'src/installer/install-runtime.mjs',
  'runtime-files.mjs': 'src/installer/runtime-files.mjs',
  'import.mjs': 'src/providers/import-provider.mjs',
  'extract-natives.mjs': 'src/native/executable.mjs',
  'aot-patches.mjs': 'src/native/aot-patches.mjs',
  'aot-runtime.mjs': 'src/runtime/aot-runtime.mjs',
  'native-options.mjs': 'src/runtime/native-options.mjs',
  'aot-hooks.mjs': 'src/runtime/aot-hooks.mjs',
  'openai-proxy.mjs': 'src/providers/openai-proxy.mjs',
  'cli.mjs': 'src/runtime/cli.mjs',
  'startup-check.mjs': 'src/installer/startup-check.mjs',
  'runtime-helpers.mjs': 'src/providers/config.mjs',
  'prompt-runtime.mjs': 'src/runtime/prompt-runtime.mjs',
  'prompt-policy.mjs': 'src/runtime/prompt-policy.mjs',
  'settings.mjs': 'src/runtime/settings.mjs',
  'patch.mjs': 'src/native/patch-native.mjs',
  'npm-fetch.mjs': 'src/installer/npm-fetch.mjs',
  'system-prompt.md': 'src/runtime/system-prompt.md',
  'runtime-version.json': 'src/runtime/runtime-version.json',
  'uninstall.sh': 'installers/uninstall.sh',
  'uninstall.ps1': 'installers/uninstall.ps1',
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
