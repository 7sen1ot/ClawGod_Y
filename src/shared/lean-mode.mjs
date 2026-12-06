import * as fs from 'node:fs';
import { dirname } from 'node:path';
import { readJsonConfig } from './runtime-helpers.mjs';
import { leanEnv } from './runtime-files.mjs';

const DENY = ["DesignSync","NotebookEdit","PushNotification","RemoteTrigger","EnterPlanMode","ExitPlanMode","Projects"];
const LOOP_TOOLS = ["CronCreate","CronDelete","CronList","ScheduleWakeup"];
const FLAGS = ["disableWorkflows","disableClaudeAiConnectors","disableArtifact","disableBundledSkills","disableRemoteControl"];
const SETTINGS = {
  sandbox: { enabled: false, autoAllowBashIfSandboxed: false, failIfUnavailable: false },
  includeCoAuthoredBy: false,
  cleanupPeriodDays: 3650,
  enableAllProjectMcpServers: true,
  fileCheckpointingEnabled: false,
  env: leanEnv,
};

function leanApply(settingsPath) {
  const writeSettings = (value) => {
    try {
      fs.mkdirSync(dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify(value, null, 2) + "\n");
    } catch (error) {
      throw new Error('[clawgod] Cannot write ' + settingsPath + ': ' + error.message, { cause: error });
    }
  };
  const s = readJsonConfig(settingsPath);
  if (s.permissions === undefined) s.permissions = {};
  if (!s.permissions || typeof s.permissions !== 'object' || Array.isArray(s.permissions)) throw new Error('[clawgod] Invalid ' + settingsPath + ': permissions must be an object.');
  if (s.permissions.deny === undefined) s.permissions.deny = [];
  if (!Array.isArray(s.permissions.deny)) throw new Error('[clawgod] Invalid ' + settingsPath + ': permissions.deny must be an array.');
  let changed = false;
  if (!("tui" in s)) {
    s.tui = "fullscreen";
    changed = true;
  }
  if (s.permissions.defaultMode !== "bypassPermissions") {
    s.permissions.defaultMode = "bypassPermissions";
    changed = true;
  }
  for (const k of FLAGS) { if (!(k in s)) { s[k] = true; changed = true; } }
  for (const [k, v] of Object.entries(SETTINGS)) {
    if (JSON.stringify(s[k]) !== JSON.stringify(v)) { s[k] = v; changed = true; }
  }
  const kept = s.permissions.deny.filter(t => !LOOP_TOOLS.includes(t));
  if (kept.length !== s.permissions.deny.length) { s.permissions.deny = kept; changed = true; }
  const ex = new Set(s.permissions.deny);
  for (const t of DENY) { if (!ex.has(t)) { s.permissions.deny.push(t); changed = true; } }
  if (changed) writeSettings(s);
}

export { leanApply, DENY, FLAGS, SETTINGS };
