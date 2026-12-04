import { listCandidateDbFiles } from "./config.mjs";
import { withCindyDbs } from "./cindy-db.mjs";
import { fetchLocalLedgerRows, postUsageRecords, probeGateway } from "./magpie-client.mjs";
import { loadState, saveState, withStateLock } from "./sync-engine.mjs";
import {
  buildRid,
  clampText,
  INGEST_LIMITS,
  localDayToIso,
  nonNegInt,
  normalizeModelRef,
  sha256Hex,
  splitUsageIntoIngestChunks,
  toLocalDay,
  toServedModel,
} from "./util.mjs";

const STRIP_MODEL_PREFIXES = ["openai/", "anthropic/", "xai/", "google/", "agy-cli/", "gemini/"];

export function normalizeAgentGroup(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "claude-code" || s === "claude") return "claude";
  if (s === "acp" || s === "agy" || s === "antigravity") return "agy";
  if (s === "pi" || s === "cindy") return "cindy";
  if (s === "codex") return s;
  return s || "unknown";
}

export function canonicalModelKey(rawModel) {
  let m = normalizeModelRef(rawModel).toLowerCase();
  for (const prefix of STRIP_MODEL_PREFIXES) {
    if (m.startsWith(prefix)) {
      m = m.slice(prefix.length);
      break;
    }
  }
  m = m.replace(/-tiered-(high|medium|low)$/i, "");
  return m || "unknown";
}

function emptyTotals() {
  return { in: 0, out: 0, cache_read: 0, cache_write: 0, costUsd: 0, calls: 0 };
}

function sumTokens(t) {
  return (t.in || 0) + (t.out || 0) + (t.cache_read || 0) + (t.cache_write || 0);
}

/**
 * Compute per-dimension positive delta clamped so total delta never exceeds (cindyTotal - magpieTotal).
 */
export function computeClampedDelta(cindy, magpie, thresholdTokens = 1000) {
  const cTotal = sumTokens(cindy);
  const mTotal = sumTokens(magpie);
  const totalDelta = cTotal - mTotal;
  if (totalDelta <= thresholdTokens || totalDelta <= 0) {
    return null;
  }

  let dIn = Math.max(0, (cindy.in || 0) - (magpie.in || 0));
  let dOut = Math.max(0, (cindy.out || 0) - (magpie.out || 0));
  let dCr = Math.max(0, (cindy.cache_read || 0) - (magpie.cache_read || 0));
  let dCw = Math.max(0, (cindy.cache_write || 0) - (magpie.cache_write || 0));

  const dimSum = dIn + dOut + dCr + dCw;
  if (dimSum <= 0) return null;

  if (dimSum > totalDelta) {
    const ratio = totalDelta / dimSum;
    dIn = Math.floor(dIn * ratio);
    dOut = Math.floor(dOut * ratio);
    dCr = Math.floor(dCr * ratio);
    dCw = Math.floor(dCw * ratio);
    let rem = totalDelta - (dIn + dOut + dCr + dCw);
    if (rem > 0) {
      if (dCr > 0) { dCr += rem; rem = 0; }
      else if (dIn > 0) { dIn += rem; rem = 0; }
      else if (dOut > 0) { dOut += rem; rem = 0; }
      else { dCw += rem; }
    }
  }

  if (dIn + dOut + dCr + dCw <= thresholdTokens) return null;

  const deltaCostUsd = Math.max(0, (cindy.costUsd || 0) - (magpie.costUsd || 0));
  return {
    in: dIn,
    out: dOut,
    cache_read: dCr,
    cache_write: dCw,
    total: dIn + dOut + dCr + dCw,
    costUsd: Number(deltaCostUsd.toFixed(6)),
  };
}

/**
 * Aggregate Cindy's `daily_model_usage` across all local Cindy DBs.
 */
export function aggregateCindyDailyUsage(dbs) {
  const buckets = new Map();

  for (const db of dbs) {
    if (!db.hasTable("daily_model_usage")) continue;
    const rows = db.all(
      `SELECT day, agent_kind, model, cost_usd, cost_amount, cost_currency,
              input_tokens, output_tokens, cache_read_tokens, cache_create_tokens
       FROM daily_model_usage`,
    );

    for (const r of rows) {
      if (!r.day || !r.agent_kind) continue;
      const agent = normalizeAgentGroup(r.agent_kind);
      const displayModel = normalizeModelRef(r.model);
      const modelKey = canonicalModelKey(displayModel);
      const key = `${r.day}|${agent}|${modelKey}`;

      let b = buckets.get(key);
      if (!b) {
        b = {
          key,
          day: r.day,
          agent,
          rawAgents: new Set(),
          model: displayModel,
          modelKey,
          totals: emptyTotals(),
        };
        buckets.set(key, b);
      }
      b.rawAgents.add(r.agent_kind);
      b.totals.in += Math.max(0, Number(r.input_tokens) || 0);
      b.totals.out += Math.max(0, Number(r.output_tokens) || 0);
      b.totals.cache_read += Math.max(0, Number(r.cache_read_tokens) || 0);
      b.totals.cache_write += Math.max(0, Number(r.cache_create_tokens) || 0);
      b.totals.calls += 1;

      const usd =
        Number(r.cost_usd) > 0
          ? Number(r.cost_usd)
          : r.cost_currency === "USD" && Number(r.cost_amount) > 0
            ? Number(r.cost_amount)
            : 0;
      b.totals.costUsd += usd;
    }
  }

  return buckets;
}

/**
 * Aggregate Magpie's `this` computer ledger rows into `(day, agent, modelKey)` buckets.
 */
export function aggregateMagpieRows(rows) {
  const buckets = new Map();
  for (const r of rows) {
    const day = toLocalDay(r.t);
    if (!day) continue;
    const agent = normalizeAgentGroup(r.agent);
    const modelKey = canonicalModelKey(r.model || r.served || r.req);
    const key = `${day}|${agent}|${modelKey}`;

    let b = buckets.get(key);
    if (!b) {
      b = emptyTotals();
      buckets.set(key, b);
    }
    b.in += Math.max(0, Number(r.in) || 0);
    b.out += Math.max(0, Number(r.out) || 0);
    b.cache_read += Math.max(0, Number(r.cache_read) || 0);
    b.cache_write += Math.max(0, Number(r.cache_write) || 0);
    b.costUsd += Math.max(0, Number(r.cost) || 0);
    b.calls += 1;
  }
  return buckets;
}

/**
 * Compare Cindy's `daily_model_usage` against Magpie's local (`?computer=this`) ledger.
 * Purely read-only Dry-Run preview.
 */
export async function computeDailyGapPreview(
  config,
  { fetchImpl = fetch, ledgerRows = null } = {},
) {
  let gatewayUrl = "";
  let magpieRows = ledgerRows;
  let ledgerTruncated = false;
  if (!magpieRows) {
    gatewayUrl = await probeGateway(config.gatewayCandidates, fetchImpl);
    if (!gatewayUrl) {
      return { ok: false, error: "Unable to reach local Magpie gateway", items: [], summary: null };
    }
    const ledger = await fetchLocalLedgerRows(gatewayUrl, {
      period: "all",
      computer: "this",
      fetchImpl,
    });
    magpieRows = ledger.rows;
    ledgerTruncated = Boolean(ledger.truncated);
  }

  const dbFiles = listCandidateDbFiles(config.cindyDir);
  let cindyBuckets = new Map();
  await withCindyDbs(dbFiles, async (dbs) => {
    cindyBuckets = aggregateCindyDailyUsage(dbs);
  });

  const magpieBuckets = aggregateMagpieRows(magpieRows);
  const items = [];
  let totalDeltaTokens = 0;
  let totalCindyCostUsd = 0;

  for (const c of cindyBuckets.values()) {
    const m = magpieBuckets.get(c.key) || emptyTotals();
    const delta = computeClampedDelta(c.totals, m, config.dailyGapThresholdTokens);
    if (!delta) continue;

    totalDeltaTokens += delta.total;
    totalCindyCostUsd += delta.costUsd;

    items.push({
      key: c.key,
      day: c.day,
      agent: c.agent,
      rawAgents: [...c.rawAgents],
      model: c.model,
      cindy: { ...c.totals, total: sumTokens(c.totals) },
      magpie: { ...m, total: sumTokens(m) },
      delta,
    });
  }

  items.sort((a, b) => (b.day !== a.day ? b.day.localeCompare(a.day) : b.delta.total - a.delta.total));

  return {
    ok: true,
    gatewayUrl,
    magpieLocalRowCount: magpieRows.length,
    ledgerTruncated,
    thresholdTokens: config.dailyGapThresholdTokens,
    items,
    summary: {
      gapRows: items.length,
      totalDeltaTokens,
      totalDeltaCostUsd: Number(totalCindyCostUsd.toFixed(4)),
    },
  };
}

/**
 * Convert selected Layer 2 daily gap items into Magpie ingest records and submit them.
 */
export async function commitDailyGaps(
  config,
  { selectedKeys = [], commitAll = false, useCindyCost = false, fetchImpl = fetch } = {},
) {
  const keys = Array.isArray(selectedKeys) ? selectedKeys.filter(Boolean) : [];
  if (!commitAll && keys.length === 0) {
    return {
      ok: true,
      committedItems: 0,
      ingest: { sent: 0, accepted: 0, duplicates: 0, failed: [] },
    };
  }

  const preview = await computeDailyGapPreview(config, { fetchImpl });
  if (!preview.ok) return preview;

  const filterSet = commitAll ? null : new Set(keys);
  const chosen = filterSet ? preview.items.filter((item) => filterSet.has(item.key)) : preview.items;

  if (chosen.length === 0) {
    return {
      ok: true,
      committedItems: 0,
      ingest: { sent: 0, accepted: 0, duplicates: 0, failed: [] },
    };
  }

  const records = [];
  for (const item of chosen) {
    const chunks = splitUsageIntoIngestChunks(item.delta, INGEST_LIMITS.maxTokens);
    const revHash = sha256Hex(
      `${item.delta.in}:${item.delta.out}:${item.delta.cache_read}:${item.delta.cache_write}`,
    ).slice(0, 12);
    const tIso = localDayToIso(item.day, 12);
    const totalTokens = Math.max(1, item.delta.total);

    for (let idx = 0; idx < chunks.length; idx++) {
      const ch = chunks[idx];
      const modelRef = clampText(item.model);
      const servedModel = toServedModel(modelRef);
      const rec = {
        t: tIso,
        agent: clampText(item.agent),
        provider: "cindy-reconcile",
        model: modelRef,
        ...(servedModel ? { served: servedModel } : {}),
        in: nonNegInt(ch.in),
        out: nonNegInt(ch.out),
        cache_read: nonNegInt(ch.cache_read),
        cache_write: nonNegInt(ch.cache_write),
        status: 200,
        rid: buildRid(
          config.machineId,
          "daily-gap",
          `${item.day}:${item.agent}:${item.modelKey || item.model}:p${idx}:${revHash}`,
        ),
      };

      if (useCindyCost && item.delta.costUsd > 0) {
        const chTokens = ch.in + ch.out + ch.cache_read + ch.cache_write;
        const partCost = (item.delta.costUsd * chTokens) / totalTokens;
        if (partCost > 0 && partCost <= INGEST_LIMITS.maxCostUsd) {
          rec.cost = Number(partCost.toFixed(6));
        }
      }
      records.push(rec);
    }
  }

  const ingest = await postUsageRecords(preview.gatewayUrl, records, { fetchImpl });
  await withStateLock(() => {
    const state = loadState(config.stateDir);
    state.lastSuccessAt = new Date().toISOString();
    state.totals.accepted += ingest.accepted;
    state.totals.duplicates += ingest.duplicates;
    state.totals.failed += ingest.failed.length;
    state.logs.unshift({
      t: new Date().toISOString(),
      level: ingest.failed.length > 0 ? "warn" : "info",
      message: `Layer 2 manual daily reconciliation: items=${chosen.length}, records=${ingest.sent}, accepted=${ingest.accepted}, duplicates=${ingest.duplicates}`,
      details: { selectedKeys: chosen.map((x) => x.key) },
    });
    if (state.logs.length > 80) state.logs.length = 80;
    saveState(config.stateDir, state);
  });

  return {
    ok: true,
    committedItems: chosen.length,
    ingest,
  };
}
