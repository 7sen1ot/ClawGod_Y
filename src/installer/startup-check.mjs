import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { recordCoverage } from '../runtime/settings.mjs';

const [native, expectedVersion, ...extra] = process.argv.slice(2);
const timeoutMs = Number(process.env.CLAWGOD_STARTUP_TIMEOUT_MS || 30000);
if (!native || extra.length || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
  throw new Error('Usage: bun startup-check.mjs <native-executable> [expected-version]. CLAWGOD_STARTUP_TIMEOUT_MS must be a positive integer <= 2147483647.');
}
const child = spawn(native, ['--version'], {
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true, detached: process.platform !== 'win32',
});
let output = '', finished = false, ready = false;
child.on('message', message => { if (message === 'clawgod:runtime-ready') ready = true; });
const capture = chunk => { output = (output + chunk.toString('utf8')).slice(-1024 * 1024); };
child.stdout.on('data', capture);
child.stderr.on('data', capture);
const finish = (code, message) => {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  writeFileSync(join(dirname(native), 'startup-check.log'), output + (message ? '\n' + message + '\n' : ''));
  if (output) process.stdout.write(output);
  if (message) process.stderr.write('[clawgod] ' + message + '\n');
  recordCoverage?.('startup', code === 0);
  process.exitCode = code;
};
const timer = setTimeout(() => {
  if (child.pid) {
    if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 2000 });
    else { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
    try { child.kill(); } catch {}
  }
  child.stdout.destroy(); child.stderr.destroy(); child.unref();
  finish(124, 'Native AOT startup timed out.');
}, timeoutMs);
child.once('error', error => finish(1, error.message));
child.once('close', code => {
  const version = output.match(/^(\d+\.\d+\.\d+) \(ClawGod_Y\)\s*$/m)?.[1];
  if (code !== 0) finish(code || 1, 'Native AOT startup failed.');
  else if (!version) finish(1, 'Native AOT version label is missing.');
  else if (expectedVersion && version !== expectedVersion) finish(1, `Expected Claude Code ${expectedVersion}, got ${version}.`);
  else if (!ready) finish(1, 'Native AOT preload did not confirm runtime initialization.');
  else finish(0);
});
