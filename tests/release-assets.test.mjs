import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { prepareInstallers, verifyAssets, assets } from '../scripts/release-assets.mjs';

test('release-assets.test', async () => {
const repository = resolve(import.meta.dirname, '..');

const root = mkdtempSync(join(tmpdir(), 'clawgod-ci-gates-'));
try {
  const release = join(root, 'release');
  mkdirSync(join(release, 'dist'), { recursive: true });
  const originals = Object.fromEntries(['install.sh', 'install.ps1'].map(name => [name, readFileSync(join(repository, 'installers', name), 'utf8')]));
  const uninstallers = Object.fromEntries(['uninstall.sh', 'uninstall.ps1'].map(name => [name, readFileSync(join(repository, 'installers', name), 'utf8')]));
  const reset = () => { for (const [name, text] of Object.entries({ ...originals, ...uninstallers })) writeFileSync(join(release, name), text); };
  reset();
  for (const name of assets) writeFileSync(join(release, 'dist', name), 'fixture binary');
  for (const tag of ['v1.2.3', 'v1.2.3-beta.1']) {
    reset();
    prepareInstallers(release, tag);
    verifyAssets(release);
    const once = readFileSync(join(release, 'install.sh'), 'utf8');
    prepareInstallers(release, tag);
    assert.equal(readFileSync(join(release, 'install.sh'), 'utf8'), once, 'Preparing a tag twice is idempotent');
    for (const [name, original] of Object.entries(originals)) {
      const actual = readFileSync(join(release, name), 'utf8');
      const pattern = name.endsWith('.sh') ? /^CLAWGOD_RELEASE=".*"$/m : /^\$ClawRelease = '.*'$/m;
      assert.ok(actual.match(pattern)[0].includes(tag));
      assert.equal(actual.replace(pattern, ''), original.replace(pattern, ''), 'Only the self-version may change');
    }
    for (const [name, original] of Object.entries(uninstallers)) {
      assert.equal(readFileSync(join(release, name), 'utf8'), original, 'Standalone uninstallers must remain unchanged');
    }
  }
  for (const tag of ['vfoo', 'v1.2.3;echo bad', 'v1.2.3\nextra', 'v1.2.3\n']) assert.throws(() => prepareInstallers(release, tag), /Invalid release tag/);
  for (const invalid of [originals['install.ps1'].replace('$ClawRelease =', '$MissingVersion ='),
    '\ufeff' + originals['install.ps1'], originals['install.ps1'] + '\n{{CLAWGOD:missing}}',
    originals['install.ps1'] + "\n$ClawRelease = 'duplicate'\n"]) {
    reset();
    writeFileSync(join(release, 'install.ps1'), invalid);
    assert.throws(() => prepareInstallers(release, 'v1.2.3'));
    assert.equal(readFileSync(join(release, 'install.sh'), 'utf8'), originals['install.sh'], 'Failed preparation must not partly update installers');
  }
  reset();
  for (const name of [...Object.keys(uninstallers), ...assets.map(name => join('dist', name))]) {
    const path = join(release, name);
    const original = readFileSync(path);
    rmSync(path);
    assert.throws(() => verifyAssets(release), /missing|ENOENT/);
    writeFileSync(path, '');
    assert.throws(() => verifyAssets(release), /empty/);
    writeFileSync(path, original);
  }
} finally { rmSync(root, { recursive: true, force: true }); }
console.log('[release-assets.test] final release assets passed');

});
