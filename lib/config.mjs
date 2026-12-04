import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_PORT = 3468;
export const DEFAULT_SYNC_INTERVAL_SEC = 300;
export const DEFAULT_DAILY_GAP_THRESHOLD_TOKENS = 1000;

/**
 * Resolve Magpie's configuration directory using Magpie's own precedence:
 * MAGPIE_CONFIG_DIR -> process.cwd() (portable/host spawn) -> XDG_CONFIG_HOME/magpie -> ~/.config/magpie.
 */
export function resolveMagpieConfigDir(pluginRoot = "") {
  if (process.env.MAGPIE_CONFIG_DIR) {
    return path.resolve(process.env.MAGPIE_CONFIG_DIR);
  }
  try {
    const cwd = process.cwd();
    const resolvedRoot = pluginRoot ? path.resolve(pluginRoot) : "";
    if (
      cwd &&
      cwd !== resolvedRoot &&
      (fs.existsSync(path.join(cwd, "usage.jsonl")) ||
        fs.existsSync(path.join(cwd, "plugins.json")) ||
        fs.existsSync(path.join(cwd, "usage-computer.json")))
    ) {
      return cwd;
    }
  } catch {}
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && path.isAbsolute(xdg)) {
    return path.join(xdg, "magpie");
  }
  return path.join(os.homedir(), ".config", "magpie");
}

/**
 * Candidate Cindy data directories across Windows, Linux/NAS, and macOS.
 */
export function resolveCindyDir(explicitDir = "") {
  const candidates = [];
  const push = (p) => {
    if (p && typeof p === "string") {
      const resolved = path.resolve(p.trim());
      if (!candidates.includes(resolved)) candidates.push(resolved);
    }
  };

  if (explicitDir) push(explicitDir);
  if (process.env.CINDY_DIR) push(process.env.CINDY_DIR);
  if (process.env.APPDATA) push(path.join(process.env.APPDATA, "Cindy"));
  if (process.env.XDG_CONFIG_HOME) push(path.join(process.env.XDG_CONFIG_HOME, "Cindy"));
  const home = os.homedir();
  push(path.join(home, "AppData", "Roaming", "Cindy"));
  push(path.join(home, ".config", "Cindy"));
  push(path.join(home, "Library", "Application Support", "Cindy"));
  push(path.join(home, ".cindy"));

  for (const dir of candidates) {
    if (
      fs.existsSync(dir) &&
      (fs.existsSync(path.join(dir, "codex-home")) ||
        fs.existsSync(path.join(dir, "codex-accounts")) ||
        listCandidateDbFiles(dir).length > 0)
    ) {
      return dir;
    }
  }
  return candidates[0] || path.join(home, ".config", "Cindy");
}

/**
 * List Cindy SQLite DB files (`cindy-*.db`) in `cindyDir`.
 */
export function listCandidateDbFiles(cindyDir) {
  if (!cindyDir || !fs.existsSync(cindyDir)) return [];
  try {
    return fs
      .readdirSync(cindyDir, { withFileTypes: true })
      .filter(
        (e) =>
          e.isFile() &&
          /^cindy-.+\.db$/i.test(e.name) &&
          !/^cindy-local-v\d+\.db$/i.test(e.name),
      )
      .map((e) => path.join(cindyDir, e.name))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Read Magpie's stable computer ID from `usage-computer.json` (fallback: host hash).
 */
export function resolveMachineId(magpieDir) {
  try {
    const file = path.join(magpieDir, "usage-computer.json");
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed.id === "string" && /^[a-zA-Z0-9_-]{4,64}$/.test(parsed.id)) {
        return parsed.id;
      }
    }
  } catch {}
  return crypto
    .createHash("sha256")
    .update(`${os.hostname()}:${os.homedir()}:${os.platform()}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Build candidate loopback URLs for the local Magpie gateway.
 */
export function gatewayCandidates(optionsGateway = "") {
  const out = [];
  const push = (val) => {
    const text = String(val || "").trim().replace(/\/+$/, "");
    if (text && /^https?:\/\//i.test(text) && !out.includes(text)) {
      out.push(text);
    }
  };
  push(optionsGateway);
  push(process.env.GATEWAY);
  push(process.env.MAGPIE_GATEWAY);

  const addr = process.env.MAGPIE_ADDR;
  if (addr) {
    const text = String(addr)
      .trim()
      .replace(/^(0\.0\.0\.0|\[::\])(:|$)/, "127.0.0.1$2");
    if (/^(\[[0-9a-f:.]+\]|[\w.-]+):\d+$/.test(text)) {
      push(`http://${text}`);
    } else if (/^https?:\/\//i.test(text)) {
      push(text);
    }
  }
  push("http://127.0.0.1:3425");
  return out;
}

/**
 * Resolve runtime configuration directory for plugin incremental state & logs.
 */
export function resolvePluginStateDir(magpieDir) {
  if (process.env.CINDY_ADDON_STATE_DIR) {
    return path.resolve(process.env.CINDY_ADDON_STATE_DIR);
  }
  return path.join(magpieDir, "plugin-work", "magpie-cindy-addon");
}

export function normalizeOptions(raw = {}, pluginRoot = "") {
  const magpieDir = resolveMagpieConfigDir(pluginRoot);
  const rawPort = raw.port === "" || raw.port === null || raw.port === undefined ? process.env.PORT : raw.port;
  const portNum = Number(rawPort);
  const port = Number.isInteger(portNum) && portNum > 0 && portNum < 65536 ? portNum : DEFAULT_PORT;

  const intervalNum = Number(raw.syncIntervalSec ?? process.env.CINDY_SYNC_INTERVAL_SEC);
  const syncIntervalSec =
    Number.isFinite(intervalNum) && intervalNum >= 30 ? Math.floor(intervalNum) : DEFAULT_SYNC_INTERVAL_SEC;

  const thresholdNum = Number(raw.dailyGapThresholdTokens);
  const dailyGapThresholdTokens =
    Number.isFinite(thresholdNum) && thresholdNum >= 0
      ? Math.floor(thresholdNum)
      : DEFAULT_DAILY_GAP_THRESHOLD_TOKENS;

  return {
    port,
    syncIntervalSec,
    enableCodexIsolated: raw.enableCodexIsolated !== false,
    enableAuxiliary: raw.enableAuxiliary !== false,
    enableSubagentRuns: raw.enableSubagentRuns !== false,
    dailyGapThresholdTokens,
    magpieDir,
    cindyDir: resolveCindyDir(raw.cindyDir),
    stateDir: resolvePluginStateDir(magpieDir),
    machineId: resolveMachineId(magpieDir),
    gatewayCandidates: gatewayCandidates(raw.gateway),
  };
}
