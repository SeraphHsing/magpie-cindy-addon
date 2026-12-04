import fs from "node:fs";
import path from "node:path";
import {
  buildRid,
  clampIsoTimestamp,
  clampText,
  isMagpieProvider,
  nonNegInt,
  normalizeCindyProvider,
  normalizeModelRef,
  toServedModel,
} from "./util.mjs";

function collectRolloutJsonl(rootDir, out = []) {
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  for (const sub of ["sessions", "archived_sessions"]) {
    const start = path.join(rootDir, sub);
    if (!fs.existsSync(start)) continue;
    const stack = [start];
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
        } else if (e.isFile() && e.name.endsWith(".jsonl") && e.name !== "session_index.jsonl") {
          out.push(full);
        }
      }
    }
  }
  return out;
}

/**
 * Discover all isolated Cindy Codex rollout files and tag each with an optional
 * directory-level provider (from `codex-accounts/<owner>/<provider>/`).
 */
export function discoverCodexRolloutFiles(cindyDir) {
  const results = [];
  if (!cindyDir || !fs.existsSync(cindyDir)) return results;

  const codexHome = path.join(cindyDir, "codex-home");
  for (const file of collectRolloutJsonl(codexHome)) {
    const id = extractUuidFromFilename(file);
    results.push({
      filePath: file,
      relKey: path.relative(cindyDir, file).replace(/\\/g, "/"),
      cursorKey: `codex-home:${id}`,
      dirProvider: "",
    });
  }

  const accountsDir = path.join(cindyDir, "codex-accounts");
  if (fs.existsSync(accountsDir)) {
    let owners = [];
    try {
      owners = fs.readdirSync(accountsDir, { withFileTypes: true });
    } catch {}
    for (const owner of owners) {
      if (!owner.isDirectory()) continue;
      const ownerPath = path.join(accountsDir, owner.name);
      let providers = [];
      try {
        providers = fs.readdirSync(ownerPath, { withFileTypes: true });
      } catch {}
      for (const prov of providers) {
        if (!prov.isDirectory()) continue;
        const provPath = path.join(ownerPath, prov.name);
        for (const file of collectRolloutJsonl(provPath)) {
          const id = extractUuidFromFilename(file);
          results.push({
            filePath: file,
            relKey: path.relative(cindyDir, file).replace(/\\/g, "/"),
            cursorKey: `codex-accounts/${owner.name}/${prov.name}:${id}`,
            dirProvider: prov.name,
          });
        }
      }
    }
  }

  results.sort((a, b) => a.relKey.localeCompare(b.relKey));
  return results;
}

function extractUuidFromFilename(filePath) {
  const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(
    path.basename(filePath),
  );
  return m ? m[1] : path.basename(filePath, ".jsonl");
}

function normalizeCodexProvider(raw) {
  const p = String(raw || "").trim();
  if (!p) return "openai";
  if (p === "cindy_openai") return "openai";
  return normalizeCindyProvider(p, "openai");
}

function sameUsageTotals(a, b) {
  if (!a || !b) return false;
  return (
    (a.input_tokens || 0) === (b.input_tokens || 0) &&
    (a.cached_input_tokens || 0) === (b.cached_input_tokens || 0) &&
    (a.cache_write_input_tokens || 0) === (b.cache_write_input_tokens || 0) &&
    (a.output_tokens || 0) === (b.output_tokens || 0) &&
    (a.reasoning_output_tokens || 0) === (b.reasoning_output_tokens || 0)
  );
}

/**
 * Parse a single Codex rollout JSONL file into Magpie ingest records.
 * Mirrors Magpie's `internal/sessions/codex.go` spent() calculation:
 * `input_tokens` includes cached + cache_write tokens, so those are subtracted.
 */
export function parseCodexRolloutFile(
  filePath,
  {
    machineId,
    dirProvider = "",
    sessionProviderMap = new Map(),
    startLine = 0,
    carryState = null,
  },
) {
  const content = fs.readFileSync(filePath, "utf8");
  const lines = content.split(/\r?\n/);

  let sessionId = carryState?.sessionId || extractUuidFromFilename(filePath);
  let metaProvider = carryState?.metaProvider || "";
  let model = carryState?.model || "";
  let prevTotal = carryState?.prevTotal ? { ...carryState.prevTotal } : null;
  let skippedReason = "";

  const records = [];
  let nonEmptyProcessed = startLine;

  for (let i = startLine; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch {
      continue;
    }

    if (obj.type === "session_meta" && obj.payload) {
      if (typeof obj.payload.id === "string" && obj.payload.id.trim()) {
        sessionId = obj.payload.id.trim();
      }
      if (typeof obj.payload.model_provider === "string" && obj.payload.model_provider.trim()) {
        metaProvider = obj.payload.model_provider.trim();
      }
    } else if (obj.type === "turn_context" && obj.payload?.model) {
      model = String(obj.payload.model).trim();
    }

    const dbProvider = sessionProviderMap.get(sessionId) || "";
    const resolvedProviderRaw = dirProvider || dbProvider || metaProvider || "openai";
    if (isMagpieProvider(dirProvider) || isMagpieProvider(dbProvider) || isMagpieProvider(metaProvider)) {
      skippedReason = `magpie-gateway:${resolvedProviderRaw}`;
      nonEmptyProcessed = i + 1;
      continue;
    }

    if (obj.type === "event_msg" && obj.payload?.type === "token_count" && obj.payload.info) {
      const info = obj.payload.info;
      const tot = info.total_token_usage;
      const last = info.last_token_usage;

      let step = null;
      if (tot && typeof tot === "object") {
        if (sameUsageTotals(tot, prevTotal)) {
          nonEmptyProcessed = i + 1;
          continue;
        }
        const canDiff =
          prevTotal &&
          (tot.input_tokens || 0) >= (prevTotal.input_tokens || 0) &&
          (tot.output_tokens || 0) >= (prevTotal.output_tokens || 0);
        if (canDiff) {
          step = {
            input_tokens: Math.max(0, (tot.input_tokens || 0) - (prevTotal.input_tokens || 0)),
            cached_input_tokens: Math.max(
              0,
              (tot.cached_input_tokens || 0) - (prevTotal.cached_input_tokens || 0),
            ),
            cache_write_input_tokens: Math.max(
              0,
              (tot.cache_write_input_tokens || 0) - (prevTotal.cache_write_input_tokens || 0),
            ),
            output_tokens: Math.max(0, (tot.output_tokens || 0) - (prevTotal.output_tokens || 0)),
            reasoning_output_tokens: Math.max(
              0,
              (tot.reasoning_output_tokens || 0) - (prevTotal.reasoning_output_tokens || 0),
            ),
          };
        } else if (last && typeof last === "object") {
          step = last;
        } else {
          step = tot;
        }
        prevTotal = {
          input_tokens: tot.input_tokens || 0,
          cached_input_tokens: tot.cached_input_tokens || 0,
          cache_write_input_tokens: tot.cache_write_input_tokens || 0,
          output_tokens: tot.output_tokens || 0,
          reasoning_output_tokens: tot.reasoning_output_tokens || 0,
        };
      } else if (last && typeof last === "object") {
        step = last;
      }

      if (step && i >= startLine) {
        const rawCacheRead = Math.max(0, Math.floor(Number(step.cached_input_tokens) || 0));
        const rawCacheWrite = Math.max(0, Math.floor(Number(step.cache_write_input_tokens) || 0));
        const rawIn = Math.max(0, Math.floor(Number(step.input_tokens) || 0));
        const netIn = nonNegInt(Math.max(0, rawIn - rawCacheRead - rawCacheWrite));
        const cacheRead = nonNegInt(rawCacheRead);
        const cacheWrite = nonNegInt(rawCacheWrite);
        const out = nonNegInt(step.output_tokens);
        const reasoning = nonNegInt(step.reasoning_output_tokens);

        if (netIn + out + cacheRead + cacheWrite > 0) {
          const eventKey = `${sessionId}:${obj.ordinal ?? i}:${obj.timestamp || i}`;
          const modelRef = normalizeModelRef(model || "codex-unknown");
          const servedModel = toServedModel(modelRef);
          records.push({
            t: clampIsoTimestamp(obj.timestamp),
            agent: "codex",
            provider: clampText(normalizeCodexProvider(resolvedProviderRaw)),
            model: modelRef,
            ...(servedModel ? { served: servedModel } : {}),
            in: netIn,
            out,
            cache_read: cacheRead,
            cache_write: cacheWrite,
            reasoning,
            status: 200,
            session: clampText(sessionId),
            rid: buildRid(machineId, "codex", eventKey),
          });
        }
      }
    }
    nonEmptyProcessed = i + 1;
  }

  return {
    records: skippedReason ? [] : records,
    skippedReason,
    nextCursor: {
      processedLines: nonEmptyProcessed,
      sessionId,
      metaProvider,
      model,
      prevTotal,
    },
  };
}

/**
 * Scan all isolated Codex rollouts in `cindyDir`, skipping unchanged files using `fileCursorMap`.
 */
export function scanIsolatedCodex({
  cindyDir,
  machineId,
  sessionProviderMap = new Map(),
  fileCursorMap = {},
  ignoreCursors = false,
}) {
  const files = discoverCodexRolloutFiles(cindyDir);
  const records = [];
  const nextCursors = {};
  let skippedFiles = 0;
  let skippedGatewayFiles = 0;
  let scannedFiles = 0;

  for (const f of files) {
    let stat;
    try {
      stat = fs.statSync(f.filePath);
    } catch {
      continue;
    }
    const cKey = f.cursorKey || f.relKey;
    const prev = !ignoreCursors ? fileCursorMap[cKey] || fileCursorMap[f.relKey] : null;
    if (prev && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) {
      nextCursors[cKey] = prev;
      skippedFiles++;
      continue;
    }

    const canResume = prev && stat.size >= (prev.size || 0) && prev.processedLines > 0;
    const parsed = parseCodexRolloutFile(f.filePath, {
      machineId,
      dirProvider: f.dirProvider,
      sessionProviderMap,
      startLine: canResume ? prev.processedLines : 0,
      carryState: canResume ? prev : null,
    });

    scannedFiles++;
    if (parsed.skippedReason) {
      skippedGatewayFiles++;
    } else {
      records.push(...parsed.records);
    }

    nextCursors[cKey] = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ...parsed.nextCursor,
    };
  }

  return {
    records,
    nextCursors,
    stats: {
      totalFiles: files.length,
      scannedFiles,
      unchangedFiles: skippedFiles,
      skippedGatewayFiles,
      emittedRecords: records.length,
    },
  };
}
