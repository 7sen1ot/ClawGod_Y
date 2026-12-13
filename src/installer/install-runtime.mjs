import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { downloadTarball, fetchPackage, get, resolvePackage } from './npm-fetch.mjs';
import { payloads, obsoleteFiles, generatedFiles, runtimeDirectories } from './runtime-files.mjs';

const sourceDir = dirname(fileURLToPath(import.meta.url));
const installDir = join(homedir(), '.clawgod');
const binDir = join(homedir(), '.local', 'bin');
const windows = process.platform === 'win32';
const launcher = join(binDir, windows ? 'clawgod.cmd' : 'clawgod');
const nativeName = windows ? 'clawgod.native.exe' : 'clawgod.native';

function run(script, args, runtime) {
  const result = spawnSync(process.execPath, [join(runtime, script), ...args], {
    stdio: ['ignore', 'inherit', 'pipe'], encoding: 'utf8', windowsHide: true,
    env: { ...process.env, CLAWGOD_RUNTIME_DIR: runtime },
  });
  if (result.error || result.status !== 0) {
    const reason = result.stderr?.match(/^error: (.+)$/m)?.[1] || result.stderr?.trim().split('\n').at(-1);
    throw new Error(`${script} failed: ${result.error?.message || reason || `exit ${result.status}`}`);
  }
}

function ownedNames() {
  const names = new Set([...payloads, ...obsoleteFiles, ...generatedFiles, ...runtimeDirectories]);
  if (existsSync(installDir)) for (const name of readdirSync(installDir)) {
    if (/^cli\.compiled-|^claude\.fallback\.\d+\.exe$/.test(name)) names.add(name);
  }
  return [...names];
}

// Every recursive operation stays under a fixed lifecycle directory.
function removeOwned(directory, name) {
  const base = resolve(directory), target = resolve(base, name);
  if (!target.startsWith(base + sep)) throw new Error(`Invalid runtime path: ${name}`);
  rmSync(target, { recursive: true, force: true });
}

function shellQuote(value) { return "'" + value.replaceAll("'", "'\\''") + "'"; }

function launcherSource() {
  if (windows) {
    const cmdPath = value => {
      if (/[\r\n"]/.test(value)) throw new Error('Launcher paths cannot contain quotes or newlines');
      return value.replaceAll('%', '%%');
    };
    const runtime = '%USERPROFILE%\\.clawgod';
    const bunRelative = relative(homedir(), process.execPath);
    const bun = !isAbsolute(bunRelative) && !bunRelative.startsWith('..')
      ? '%USERPROFILE%\\' + cmdPath(bunRelative)
      : /[^\x00-\x7f]/.test(process.execPath) ? 'bun' : cmdPath(process.execPath);
    return ['@echo off', 'setlocal DisableDelayedExpansion', `set "CLAWGOD_RUNTIME_DIR=${runtime}"`,
      'if /I "%~1"=="import" goto manage', 'if /I "%~1"=="--uninstall" goto manage',
      'if /I "%~1"=="update" goto manage', 'if /I "%~1"=="upgrade" goto manage',
      `"${runtime}\\${nativeName}" %*`, 'exit /b %ERRORLEVEL%', ':manage',
      `"${bun}" "${runtime}\\cli.mjs" %*`, 'exit /b %ERRORLEVEL%', ''].join('\r\n');
  }
  return `#!/bin/sh
export CLAWGOD_RUNTIME_DIR=${shellQuote(installDir)}
case "$1" in
  import|update|upgrade|--uninstall) exec ${shellQuote(process.execPath)} "$CLAWGOD_RUNTIME_DIR/cli.mjs" "$@" ;;
esac
exec "$CLAWGOD_RUNTIME_DIR/${nativeName}" "$@"
`;

}

function updatePath() {
  if (!windows) {
    if (!(process.env.PATH || '').split(':').includes(binDir)) console.log(`Add ${binDir} to PATH to run clawgod.`);
    return;
  }
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "$p=[Environment]::GetEnvironmentVariable('Path','User'); $b=$env:CLAWGOD_BIN_DIR; if (-not ($p -split ';' | Where-Object { $_.TrimEnd('\\') -ieq $b.TrimEnd('\\') })) { [Environment]::SetEnvironmentVariable('Path', ($b+';'+$p), 'User') }"],
  { windowsHide: true, env: { ...process.env, CLAWGOD_BIN_DIR: binDir }, encoding: 'utf8' });
  if (result.error || result.status !== 0) console.warn(`Could not update PATH; add ${binDir} manually.`);
}

async function withInstallLock(action) {
  if (existsSync(installDir) && lstatSync(installDir).isSymbolicLink()) throw new Error('The installation directory cannot be a symlink');
  const lock = join(homedir(), '.clawgod-install.lock');
  try { writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`Another installation or update holds ${lock}. Remove it only if that process has stopped.`);
  }
  try { return await action(); }
  finally { rmSync(lock, { force: true }); }
}

export function uninstallRuntime() {
  return withInstallLock(() => {
    if (existsSync(launcher) && readFileSync(launcher, 'utf8').includes('.clawgod')) rmSync(launcher);
    for (const name of ownedNames()) removeOwned(installDir, name);
    console.log('ClawGod_Y uninstalled. Provider settings and session data were retained.');
  });
}

const repo = '7sen1ot/ClawGod_Y';

async function latestRelease() {
  const response = await get(`https://api.github.com/repos/${repo}/releases/latest`, AbortSignal.timeout(30_000));
  const tag = (await response.json()).tag_name;
  if (typeof tag !== 'string' || !/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) throw new Error('Invalid ClawGod_Y release tag');
  return tag.slice(1);
}

function runtimeMetadata(directory) {
  const metadata = JSON.parse(readFileSync(join(directory, '../runtime/runtime-version.json'), 'utf8'));
  if (typeof metadata.bun !== 'string' || !metadata.version) throw new Error('Runtime metadata is incomplete. Build or extract clawgod-runtime.tar.gz before installing.');
  if (!Bun.semver.satisfies(Bun.version, metadata.bun)) throw new Error(`Bun ${metadata.bun} is required (found ${Bun.version}). Run bun upgrade.`);
  return metadata;
}

async function releaseInstaller(temporary, version) {
  const base = `https://github.com/${repo}/releases/download/v${version}`;
  console.log(`Downloading ClawGod_Y ${version}`);
  const [archive, sums] = await Promise.all([
    downloadTarball(`${base}/clawgod-runtime.tar.gz`),
    get(`${base}/SHA256SUMS`, AbortSignal.timeout(30_000)).then(response => response.text()),
  ]);
  const expected = sums.match(/^([a-f0-9]{64})[ \t]+\*?clawgod-runtime\.tar\.gz[ \t]*\r?$/m)?.[1];
  if (!expected || createHash('sha256').update(archive).digest('hex') !== expected) {
    throw new Error('ClawGod_Y runtime SHA-256 mismatch');
  }
  const release = join(temporary, 'release');
  mkdirSync(release);
  const result = spawnSync('tar', ['-xzf', '-', '-C', release], { input: archive, windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`Cannot extract ClawGod_Y: ${result.error?.message || result.stderr}`);
  if (!existsSync(join(release, 'aot-patches.mjs'))) {
    console.warn(`ClawGod_Y ${version} predates native AOT support. Keeping the installed runtime.`);
    return;
  }
  if (runtimeMetadata(release).version !== version) throw new Error('ClawGod_Y release version mismatch');
  // Let the verified release use its own payload list, launcher and patcher.
  const installer = await import(pathToFileURL(join(release, 'install-runtime.mjs')).href);
  if (typeof installer.installResolved !== 'function') throw new Error('This release requires the standalone ClawGod_Y installer.');
  return installer.installResolved;
}

export async function installRuntime(version, { update = false } = {}) {
  if (!/^(?:latest|stable|\d+\.\d+\.\d+)$/.test(version)) throw new Error('Expected latest, stable or an upstream version such as 2.1.346');
  if (!['win32', 'darwin', 'linux'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch)) throw new Error('Unsupported platform');
  return withInstallLock(async () => {
    const current = runtimeMetadata(sourceDir);
    let suffix = `${process.platform}-${process.arch}`;
    if (process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime) suffix += '-musl';
    const [upstream, latest] = await Promise.all([
      resolvePackage(`@anthropic-ai/claude-code-${suffix}`, version),
      update ? latestRelease() : undefined,
    ]);
    const temporary = mkdtempSync(join(homedir(), '.clawgod-install-'));
    try {
      const upgrade = update && Bun.semver.order(latest, current.version) > 0
        ? await releaseInstaller(temporary, latest) : undefined;
      const marker = join(installDir, '.upstream-version');
      if (update && !upgrade && existsSync(marker) && readFileSync(marker, 'utf8').trim() === upstream.version &&
          existsSync(join(installDir, nativeName)) && payloads.every(name => existsSync(join(installDir, name)))) {
        console.log(`ClawGod_Y ${current.version} and native ${upstream.version} are already up to date.`);
        return;
      }
      await (upgrade || installResolved)(temporary, upstream);
    } finally {
      removeOwned(homedir(), basename(temporary));
    }
  });
}

export async function installResolved(temporary, upstream) {
  const runtimeVersion = runtimeMetadata(sourceDir);
  const stagedRuntime = join(temporary, 'runtime');
  mkdirSync(stagedRuntime);
  for (const name of payloads) copyFileSync(join(sourceDir, name), join(stagedRuntime, name));
  await fetchPackage(upstream, temporary, join(installDir, '.upstream.tgz'));
  const packageDir = join(temporary, 'package');
  const upstreamVersion = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')).version;
  if (upstreamVersion !== upstream.version) throw new Error('Upstream package version mismatch');
  const native = join(packageDir, windows ? 'claude.exe' : 'claude');
  if (!lstatSync(native).isFile()) throw new Error('Upstream native executable is missing');
  const patched = join(stagedRuntime, nativeName);
  run('patch.mjs', [native, patched], stagedRuntime);
  run('startup-check.mjs', [patched, upstreamVersion], stagedRuntime);
  writeFileSync(join(stagedRuntime, '.upstream-version'), upstreamVersion + '\n');
  writeFileSync(join(stagedRuntime, '.clawgod-version'), runtimeVersion.version + '\n');
  const files = [...payloads, nativeName, 'startup-check.log', '.upstream-version', '.clawgod-version'];
  if (existsSync(join(temporary, '.upstream.tgz'))) {
    renameSync(join(temporary, '.upstream.tgz'), join(stagedRuntime, '.upstream.tgz'));
    files.push('.upstream.tgz');
  }

  let snapshot, replacing = false, committed = false;
  const moved = [];
  const names = ownedNames();
  try {
    mkdirSync(installDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    snapshot = mkdtempSync(join(dirname(installDir), '.clawgod-rollback-'));
    const hadLauncher = existsSync(launcher);
    if (hadLauncher) copyFileSync(launcher, join(snapshot, 'launcher'));
    writeFileSync(join(snapshot, 'launcher-state.json'), JSON.stringify({ existed: hadLauncher }));
    for (const name of names) if (existsSync(join(installDir, name))) {
      renameSync(join(installDir, name), join(snapshot, name));
      moved.push(name);
    }
    replacing = true;
    for (const name of files) renameSync(join(stagedRuntime, name), join(installDir, name));
    const temporaryLauncher = `${launcher}.${process.pid}.tmp`;
    writeFileSync(temporaryLauncher, launcherSource(), { mode: 0o755 });
    renameSync(temporaryLauncher, launcher);
    committed = true;
    updatePath();
    console.log(`ClawGod_Y ${runtimeVersion.version} installed (native ${upstreamVersion}). Run clawgod.`);
  } catch (error) {
    if (snapshot && !committed && (replacing || moved.length)) {
      try {
        if (replacing) for (const name of ownedNames()) removeOwned(installDir, name);
        for (const name of moved) renameSync(join(snapshot, name), join(installDir, name));
        const state = JSON.parse(readFileSync(join(snapshot, 'launcher-state.json'), 'utf8'));
        if (state.existed) copyFileSync(join(snapshot, 'launcher'), launcher);
        else rmSync(launcher, { force: true });
        console.error('Restored the previous installation.');
      } catch (rollbackError) {
        console.error(`Rollback failed: ${rollbackError.message}. Backup retained at ${snapshot}`);
        snapshot = undefined;
      }
    }
    throw error;
  } finally {
    removeOwned(binDir, basename(launcher) + `.${process.pid}.tmp`);
    if (snapshot) {
      try { removeOwned(dirname(installDir), basename(snapshot)); }
      catch { console.warn(`Could not remove the old runtime snapshot at ${snapshot}; close any running ClawGod_Y process and remove it manually.`); }
    }
  }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args.length > 1) throw new Error('Expected one upstream version or --uninstall');
    if (args[0] === '--uninstall') await uninstallRuntime();
    else await installRuntime(args[0] || runtimeMetadata(sourceDir).upstreamVersion);
  } catch (error) { console.error(`[clawgod] ${error.message}`); process.exitCode = 1; }
}
