import fs from "node:fs";
import path from "node:path";
import { listCandidateDbFiles } from "./config.mjs";
import { withCindyDbs } from "./cindy-db.mjs";
import { scanIsolatedCodex } from "./codex-scanner.mjs";
import {
  buildSessionProviderMap,
  discoverPiSessionIds,
  extractAuxiliaryReceipts,
  extractSubagentRuns,
} from "./db-extractors.mjs";
import { postUsageRecords, probeGateway } from "./magpie-client.mjs";

const STATE_FILENAME = "state.json";
const MAX_LOGS = 80;
let stateMutex = Promise.resolve();

/**
 * Serialize read-modify-write operations on `state.json` inside the process.
 */
export async function withStateLock(fn) {
  const prev = stateMutex;
  let release;
  stateMutex = new Promise((r) => {
    release = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export function createDefaultState() {
  return {
    version: 1,
    lastRunAt: null,
    lastSuccessAt: null,
    lastError: "",
    gatewayUrl: "",
    codexFiles: {},
    dbCursors: {},
    totals: {
      accepted: 0,
      duplicates: 0,
      failed: 0,
      lastBatchRecords: 0,
      lastBatchAccepted: 0,
      lastBatchDuplicates: 0,
    },
    logs: [],
  };
}

export function loadState(stateDir) {
  const file = path.join(stateDir, STATE_FILENAME);
  if (!fs.existsSync(file)) return createDefaultState();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      ...createDefaultState(),
      ...parsed,
      totals: { ...createDefaultState().totals, ...(parsed.totals || {}) },
      codexFiles: parsed.codexFiles || {},
      dbCursors: parsed.dbCursors || {},
      logs: Array.isArray(parsed.logs) ? parsed.logs.slice(0, MAX_LOGS) : [],
    };
  } catch {
    return createDefaultState();
  }
}

export function saveState(stateDir, state) {
  fs.mkdirSync(stateDir, { recursive: true });
  const target = path.join(stateDir, STATE_FILENAME);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmp, target);
}

function appendLog(state, level, message, details = null) {
  state.logs.unshift({
    t: new Date().toISOString(),
    level,
    message,
    ...(details ? { details } : {}),
  });
  if (state.logs.length > MAX_LOGS) {
    state.logs.length = MAX_LOGS;
  }
}

/**
 * Run one Layer 1 incremental (or full rescan) pass against local Cindy data.
 * When `dryRun` is true, collects records & counts without posting or advancing cursors.
 */
export async function runLayer1Sync(
  config,
  {
    dryRun = false,
    fullRescan = false,
    fetchImpl = fetch,
    state: providedState = null,
  } = {},
) {
  const state = providedState || loadState(config.stateDir);
  const dbFiles = listCandidateDbFiles(config.cindyDir);
  const piSessionIds = discoverPiSessionIds(config.cindyDir);

  let codexResult = {
    records: [],
    nextCursors: state.codexFiles,
    stats: { totalFiles: 0, scannedFiles: 0, unchangedFiles: 0, skippedGatewayFiles: 0, emittedRecords: 0 },
  };
  const auxRecords = [];
  const subagentRecords = [];
  const nextDbCursors = { ...state.dbCursors };
  let auxSkippedGateway = 0;
  let subagentSkipped = 0;

  await withCindyDbs(dbFiles, async (dbs) => {
    const sessionProviderMap = buildSessionProviderMap(dbs);

    if (config.enableCodexIsolated) {
      codexResult = scanIsolatedCodex({
        cindyDir: config.cindyDir,
        machineId: config.machineId,
        sessionProviderMap,
        fileCursorMap: state.codexFiles,
        ignoreCursors: fullRescan || dryRun,
      });
    }

    for (const db of dbs) {
      const dbKey = path.basename(db.path);
      const savedCursor = state.dbCursors[dbKey] || {};
      const nextCursor = { ...savedCursor };

      if (config.enableAuxiliary) {
        const auxAfter =
          fullRescan || dryRun ? 0 : savedCursor.auxCursor || savedCursor.auxAt || 0;
        const aux = extractAuxiliaryReceipts({
          db,
          machineId: config.machineId,
          afterRecordedAt: auxAfter,
        });
        auxRecords.push(...aux.records);
        auxSkippedGateway += aux.skippedGateway;
        nextCursor.auxCursor = aux.nextCursor;
        nextCursor.auxAt = aux.maxRecordedAt;
      }

      if (config.enableSubagentRuns) {
        const subAfter =
          fullRescan || dryRun ? 0 : savedCursor.subagentCursor || savedCursor.subagentAt || 0;
        const sub = extractSubagentRuns({
          db,
          machineId: config.machineId,
          sessionProviderMap,
          piSessionIds,
          afterCompletedAt: subAfter,
        });
        subagentRecords.push(...sub.records);
        subagentSkipped += sub.skipped;
        nextCursor.subagentCursor = sub.nextCursor;
        nextCursor.subagentAt = sub.maxCompletedAt;
      }

      nextDbCursors[dbKey] = nextCursor;
    }
  });

  const allRecords = [...codexResult.records, ...auxRecords, ...subagentRecords];
  const breakdown = {
    codex: codexResult.records.length,
    auxiliary: auxRecords.length,
    subagent: subagentRecords.length,
    total: allRecords.length,
    codexStats: codexResult.stats,
    auxSkippedGateway,
    subagentSkipped,
    dbCount: dbFiles.length,
  };

  if (dryRun) {
    return { ok: true, dryRun: true, breakdown, sample: allRecords.slice(0, 10) };
  }

  const gatewayUrl = await probeGateway(config.gatewayCandidates, fetchImpl);
  if (!gatewayUrl) {
    const errMsg = "Unable to reach local Magpie gateway";
    await withStateLock(() => {
      const latest = providedState || loadState(config.stateDir);
      latest.lastRunAt = new Date().toISOString();
      latest.lastError = errMsg;
      appendLog(latest, "error", errMsg, { candidates: config.gatewayCandidates });
      saveState(config.stateDir, latest);
    });
    return { ok: false, error: errMsg, breakdown };
  }

  try {
    const ingest = await postUsageRecords(gatewayUrl, allRecords, { fetchImpl });
    await withStateLock(() => {
      const latest = providedState || loadState(config.stateDir);
      latest.lastRunAt = new Date().toISOString();
      latest.gatewayUrl = gatewayUrl;
      latest.codexFiles = codexResult.nextCursors;
      latest.dbCursors = nextDbCursors;
      latest.lastSuccessAt = new Date().toISOString();
      latest.lastError = "";
      latest.totals.accepted += ingest.accepted;
      latest.totals.duplicates += ingest.duplicates;
      latest.totals.failed += ingest.failed.length;
      latest.totals.lastBatchRecords = allRecords.length;
      latest.totals.lastBatchAccepted = ingest.accepted;
      latest.totals.lastBatchDuplicates = ingest.duplicates;

      if (allRecords.length > 0 || fullRescan) {
        appendLog(
          latest,
          ingest.failed.length > 0 ? "warn" : "info",
          `Layer 1 sync: sent=${ingest.sent}, accepted=${ingest.accepted}, duplicates=${ingest.duplicates}, failed=${ingest.failed.length}`,
          { breakdown, failedSample: ingest.failed.slice(0, 5) },
        );
      }
      saveState(config.stateDir, latest);
    });
    return { ok: true, dryRun: false, gatewayUrl, breakdown, ingest };
  } catch (err) {
    const errMsg = err?.message || String(err);
    await withStateLock(() => {
      const latest = providedState || loadState(config.stateDir);
      latest.lastRunAt = new Date().toISOString();
      latest.gatewayUrl = gatewayUrl;
      latest.lastError = errMsg;
      appendLog(latest, "error", `Layer 1 sync failed: ${errMsg}`, { breakdown });
      saveState(config.stateDir, latest);
    });
    return { ok: false, error: errMsg, breakdown };
  }
}
