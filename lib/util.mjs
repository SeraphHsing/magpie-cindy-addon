import crypto from "node:crypto";

export const INGEST_LIMITS = Object.freeze({
  maxBodyBytes: 32 * 1024 * 1024,
  maxRecords: 5000,
  maxTokens: 100_000_000,
  maxCostUsd: 10_000,
  maxTextLen: 256,
  earliestMs: Date.UTC(2000, 0, 1, 0, 0, 0),
});

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(String(input)).digest("hex");
}

/**
 * Clamp arbitrary text to Magpie's `ingestMaxText` (256 runes) cleanly.
 */
export function clampText(value, maxLen = INGEST_LIMITS.maxTextLen) {
  const s = String(value ?? "")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .trim();
  if (!s) return "";
  const runes = Array.from(s);
  if (runes.length <= maxLen) return s;
  return runes.slice(0, maxLen).join("");
}

/**
 * Build a deterministic `rid` guaranteed <= 256 characters and free of control chars.
 */
export function buildRid(machineId, sourceType, nativeId) {
  const prefix = `cindy:${clampText(machineId, 64)}:${clampText(sourceType, 32)}:`;
  const cleanNative = String(nativeId ?? "").replace(/[\x00-\x1f\x7f]/g, "");
  const raw = `${prefix}${cleanNative}`;
  if (Array.from(raw).length <= INGEST_LIMITS.maxTextLen) return raw;
  return `${prefix}h:${sha256Hex(cleanNative)}`;
}

/**
 * Identify Magpie-proxied provider names so Layer 1 never double-counts gateway traffic.
 */
export function isMagpieProvider(provider) {
  const p = String(provider ?? "").trim().toLowerCase();
  if (!p) return false;
  return (
    p === "magpie" ||
    p === "preset:magpie" ||
    p.startsWith("magpie-") ||
    p.startsWith("magpie_") ||
    p.startsWith("magpie:")
  );
}

/**
 * Format a timestamp (ms or ISO string) as `YYYY-MM-DD` in local timezone.
 */
export function toLocalDay(ts) {
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Convert a local YYYY-MM-DD day string and optional hour (0..23) into a valid RFC3339 timestamp
 * clamped strictly before `now + 50 minutes`.
 */
export function localDayToIso(dayStr, hour = 12, nowMs = Date.now()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayStr || "").trim());
  if (!m) return clampIsoTimestamp(nowMs, nowMs);
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hour, 0, 0, 0);
  return clampIsoTimestamp(d.getTime(), nowMs);
}

/**
 * Normalize epoch ms or ISO string to RFC3339 UTC string within Magpie's accepted time bounds.
 */
export function clampIsoTimestamp(ts, nowMs = Date.now()) {
  let ms = typeof ts === "number" ? ts : Date.parse(String(ts || ""));
  if (!Number.isFinite(ms)) ms = nowMs;
  const maxMs = nowMs + 50 * 60 * 1000;
  if (ms < INGEST_LIMITS.earliestMs) ms = INGEST_LIMITS.earliestMs;
  if (ms > maxMs) ms = maxMs;
  return new Date(ms).toISOString();
}

export function nonNegInt(n, max = INGEST_LIMITS.maxTokens) {
  const v = Math.floor(Number(n) || 0);
  if (v <= 0) return 0;
  return v > max ? max : v;
}

/**
 * Split oversized token counts into <= `maxTokens` chunks if an aggregated day ever exceeds 100M tokens
 * (for example Cindy's `acp` day cache_read can exceed 100M tokens on a single day!).
 */
export function splitUsageIntoIngestChunks(counts, maxPerChunk = INGEST_LIMITS.maxTokens) {
  const total = {
    in: Math.max(0, Math.floor(counts.in || 0)),
    out: Math.max(0, Math.floor(counts.out || 0)),
    cache_read: Math.max(0, Math.floor(counts.cache_read || 0)),
    cache_write: Math.max(0, Math.floor(counts.cache_write || 0)),
    reasoning: Math.max(0, Math.floor(counts.reasoning || 0)),
  };
  const maxField = Math.max(
    total.in,
    total.out,
    total.cache_read,
    total.cache_write,
    total.reasoning,
  );
  if (maxField === 0) return [];
  const parts = Math.max(1, Math.ceil(maxField / maxPerChunk));
  const out = [];
  let rem = { ...total };
  for (let i = 0; i < parts; i++) {
    const take = (k) => {
      const v = i === parts - 1 ? rem[k] : Math.min(rem[k], Math.ceil(total[k] / parts));
      rem[k] -= v;
      return v;
    };
    out.push({
      in: take("in"),
      out: take("out"),
      cache_read: take("cache_read"),
      cache_write: take("cache_write"),
      reasoning: take("reasoning"),
    });
  }
  return out;
}

export function normalizeModelRef(model) {
  let s = String(model ?? "").trim();
  if (!s) return "unknown";
  if (s.startsWith("acp-model:")) {
    try {
      const arr = JSON.parse(s.slice("acp-model:".length));
      if (Array.isArray(arr) && typeof arr[0] === "string" && arr[0].trim()) {
        s = arr[0].trim();
      }
    } catch {}
  }
  s = s.replace(/#billing=(subscription|api)$/i, "").trim();
  return clampText(s) || "unknown";
}

/**
 * Extract bare served model ID (without leading provider prefix) so Magpie's
 * `观测 -> 用量 -> 请求` table renders the model column cleanly like native session reads.
 */
export function toServedModel(model) {
  const norm = normalizeModelRef(model);
  if (!norm || norm === "unknown") return "";
  const slash = norm.lastIndexOf("/");
  const bare = slash >= 0 ? norm.slice(slash + 1).trim() : norm;
  return clampText(bare || norm);
}

/**
 * Normalize Cindy internal provider IDs for cleaner attribution in Magpie
 * (e.g. Cindy's built-in `xd` cloud provider -> `cindy`).
 */
export function normalizeCindyProvider(provider, fallback = "unknown") {
  const s = clampText(provider || fallback);
  if (!s) return fallback;
  return s.toLowerCase() === "xd" ? "cindy" : s;
}
