import fs from "node:fs";
import path from "node:path";
import {
  buildRid,
  clampIsoTimestamp,
  clampText,
  INGEST_LIMITS,
  isMagpieProvider,
  nonNegInt,
  normalizeCindyProvider,
  normalizeModelRef,
  toServedModel,
} from "./util.mjs";

/**
 * Build a lookup of `session_id` / `sdk_session_id` -> `provider_id` across Cindy DBs.
 */
export function buildSessionProviderMap(dbs) {
  const map = new Map();
  for (const db of dbs) {
    if (!db.hasTable("sessions")) continue;
    const rows = db.all("SELECT id, sdk_session_id, provider_id FROM sessions");
    for (const r of rows) {
      if (!r.provider_id) continue;
      if (r.id) map.set(r.id, r.provider_id);
      if (r.sdk_session_id) map.set(r.sdk_session_id, r.provider_id);
    }
  }
  return map;
}

/**
 * List session UUIDs present in `<cindyDir>/pi-agent-home/sessions/` so subagent_runs
 * does not double-count pi runs that already wrote native session JSONLs.
 */
export function discoverPiSessionIds(cindyDir) {
  const ids = new Set();
  if (!cindyDir) return ids;
  const sessDir = path.join(cindyDir, "pi-agent-home", "sessions");
  if (!fs.existsSync(sessDir)) return ids;

  const stack = [sessDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile() && e.name.endsWith(".jsonl")) {
        const stem = e.name.replace(/\.jsonl$/i, "");
        ids.add(stem);
        const underscoreIdx = stem.indexOf("_");
        if (underscoreIdx >= 0) ids.add(stem.slice(underscoreIdx + 1));
        const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
          stem,
        );
        if (uuidMatch) ids.add(uuidMatch[1]);
      }
    }
  }
  return ids;
}

function normalizeBoundaryCursor(raw) {
  if (raw && typeof raw === "object") {
    return {
      ts: Math.max(0, Number(raw.ts) || 0),
      seenIds: Array.isArray(raw.seenIds) ? raw.seenIds.map(String) : [],
    };
  }
  return { ts: Math.max(0, Number(raw) || 0), seenIds: [] };
}

/**
 * Extract un-synced `auxiliary_usage_receipts` from a Cindy DB.
 * Uses a boundary `{ ts, seenIds }` cursor so rows sharing the exact same millisecond
 * timestamp are never skipped on incremental polling.
 * Verified on Cindy schema + live DB that auxiliary receipts are NOT added into `daily_model_usage`.
 */
export function extractAuxiliaryReceipts({
  db,
  machineId,
  afterRecordedAt = 0,
}) {
  const cur = normalizeBoundaryCursor(afterRecordedAt);
  if (!db.hasTable("auxiliary_usage_receipts")) {
    return { records: [], maxRecordedAt: cur.ts, nextCursor: cur, skippedGateway: 0 };
  }
  const rows = db.all(
    `SELECT receipt_id, provider_id, model, source, harness, session_id, recorded_at,
            input_tokens, output_tokens, cache_read_tokens, cache_create_tokens
     FROM auxiliary_usage_receipts
     WHERE recorded_at >= ?
     ORDER BY recorded_at ASC, receipt_id ASC`,
    cur.ts,
  );

  const prevSeen = new Set(cur.seenIds);
  const records = [];
  let maxTs = cur.ts;
  const seenAtMax = new Set(cur.seenIds);
  let skippedGateway = 0;

  for (const r of rows) {
    if (r.recorded_at === cur.ts && prevSeen.has(r.receipt_id)) {
      continue;
    }
    if (r.recorded_at > maxTs) {
      maxTs = r.recorded_at;
      seenAtMax.clear();
    }
    if (r.recorded_at === maxTs) {
      seenAtMax.add(r.receipt_id);
    }

    if (isMagpieProvider(r.provider_id)) {
      skippedGateway++;
      continue;
    }
    const inp = nonNegInt(r.input_tokens);
    const out = nonNegInt(r.output_tokens);
    const cacheRead = nonNegInt(r.cache_read_tokens);
    const cacheWrite = nonNegInt(r.cache_create_tokens);
    if (inp + out + cacheRead + cacheWrite === 0) continue;

    const agent =
      !r.harness || r.harness === "unknown" || r.harness === "auxiliary"
        ? "cindy-aux"
        : clampText(r.harness);
    const modelRef = normalizeModelRef(r.model);
    const servedModel = toServedModel(modelRef);

    records.push({
      t: clampIsoTimestamp(r.recorded_at),
      agent,
      provider: normalizeCindyProvider(r.provider_id, "unknown"),
      model: modelRef,
      ...(servedModel ? { served: servedModel } : {}),
      in: inp,
      out,
      cache_read: cacheRead,
      cache_write: cacheWrite,
      status: 200,
      ...(r.session_id ? { session: clampText(r.session_id) } : {}),
      rid: buildRid(machineId, "aux", r.receipt_id),
    });
  }

  return {
    records,
    maxRecordedAt: maxTs,
    nextCursor: { ts: maxTs, seenIds: [...seenAtMax].slice(-500) },
    skippedGateway,
  };
}

/**
 * Extract finished non-gateway `subagent_runs` that Magpie's session scanners miss.
 * Skips `codex` (already covered by Codex rollout files) and any run whose parent session
 * uses a `magpie*` provider, as well as `pi` runs already present in `pi-agent-home/sessions`.
 */
export function extractSubagentRuns({
  db,
  machineId,
  sessionProviderMap = new Map(),
  piSessionIds = new Set(),
  afterCompletedAt = 0,
}) {
  const cur = normalizeBoundaryCursor(afterCompletedAt);
  if (!db.hasTable("subagent_runs")) {
    return { records: [], maxCompletedAt: cur.ts, nextCursor: cur, skipped: 0 };
  }

  const rows = db.all(
    `SELECT id, session_id, provider, status, model, total_tokens, duration_ms, cost_usd,
            started_at, updated_at, ended_at
     FROM subagent_runs
     WHERE deleted_at IS NULL
       AND status IN ('completed', 'failed')
       AND total_tokens > 0
       AND COALESCE(ended_at, updated_at, started_at) >= ?
     ORDER BY COALESCE(ended_at, updated_at, started_at) ASC, id ASC`,
    cur.ts,
  );

  const prevSeen = new Set(cur.seenIds);
  const records = [];
  let maxTs = cur.ts;
  const seenAtMax = new Set(cur.seenIds);
  let skipped = 0;

  for (const r of rows) {
    const doneAt = r.ended_at ?? r.updated_at ?? r.started_at ?? 0;
    if (doneAt === cur.ts && prevSeen.has(r.id)) {
      continue;
    }
    if (doneAt > maxTs) {
      maxTs = doneAt;
      seenAtMax.clear();
    }
    if (doneAt === maxTs) {
      seenAtMax.add(r.id);
    }

    const kind = String(r.provider || "").trim().toLowerCase();
    // Codex subagents emit rollout JSONLs covered by codex-scanner; claude-code subagents
    // write under ~/.claude unless missing (covered by Layer 2 daily gap if absent).
    if (kind === "codex" || kind === "claude-code") {
      skipped++;
      continue;
    }

    const parentProvider = sessionProviderMap.get(r.session_id) || "";
    if (isMagpieProvider(parentProvider)) {
      skipped++;
      continue;
    }

    if (kind === "pi" && (piSessionIds.has(r.id) || piSessionIds.has(r.session_id))) {
      skipped++;
      continue;
    }

    const totalTok = nonNegInt(r.total_tokens);
    if (totalTok <= 0) continue;

    const agent = kind === "acp" ? "agy" : clampText(kind || "cindy-subagent");
    const modelRef = normalizeModelRef(r.model);
    const servedModel = toServedModel(modelRef);
    const rec = {
      t: clampIsoTimestamp(doneAt),
      agent,
      provider: normalizeCindyProvider(parentProvider || (kind === "pi" ? "xai" : kind || "cindy"), "cindy"),
      model: modelRef,
      ...(servedModel ? { served: servedModel } : {}),
      in: totalTok,
      out: 0,
      status: r.status === "failed" ? 500 : 200,
      ...(Number.isFinite(r.duration_ms) && r.duration_ms > 0
        ? { ms: Math.min(24 * 3600 * 1000, Math.floor(r.duration_ms)) }
        : {}),
      ...(r.session_id ? { session: clampText(r.session_id) } : {}),
      rid: buildRid(machineId, "subagent", r.id),
    };

    if (Number.isFinite(r.cost_usd) && r.cost_usd > 0 && r.cost_usd <= INGEST_LIMITS.maxCostUsd) {
      rec.cost = Number(r.cost_usd.toFixed(6));
    }
    records.push(rec);
  }

  return {
    records,
    maxCompletedAt: maxTs,
    nextCursor: { ts: maxTs, seenIds: [...seenAtMax].slice(-500) },
    skipped,
  };
}
