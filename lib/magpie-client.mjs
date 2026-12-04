import { INGEST_LIMITS } from "./util.mjs";

const DEFAULT_BATCH_RECORDS = 1000;
const MAX_BATCH_BYTES = 24 * 1024 * 1024;
const LEDGER_PAGE_SIZE = 500;

async function fetchWithRetry(url, init, fetchImpl = fetch, retries = 3) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(url, {
        ...init,
        signal: init?.signal || AbortSignal.timeout(15000),
      });
      if (res.status === 503 && attempt < retries) {
        const retrySec = Number(res.headers.get("Retry-After") || "1");
        const delayMs = Math.min(3000, Math.max(250, (Number.isFinite(retrySec) ? retrySec : 1) * 1000));
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    }
  }
  throw lastErr || new Error(`request failed: ${url}`);
}

/**
 * Find the first responsive local Magpie gateway from `candidates`.
 */
export async function probeGateway(candidates, fetchImpl = fetch) {
  for (const base of candidates) {
    try {
      const res = await fetchImpl(`${base}/v1/magpie/usage?period=today`, {
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) return base;
    } catch {}
  }
  return "";
}

/**
 * Split `records` into batches satisfying Magpie's count and byte limits.
 */
export function chunkIngestBatches(
  records,
  maxRecords = DEFAULT_BATCH_RECORDS,
  maxBytes = MAX_BATCH_BYTES,
) {
  const cap = Math.min(maxRecords, INGEST_LIMITS.maxRecords);
  const byteCap = Math.min(maxBytes, INGEST_LIMITS.maxBodyBytes);
  const batches = [];
  let cur = [];
  let curBytes = 2; // []

  for (const rec of records) {
    const lineBytes = Buffer.byteLength(JSON.stringify(rec), "utf8") + 1;
    if (cur.length > 0 && (cur.length >= cap || curBytes + lineBytes > byteCap)) {
      batches.push(cur);
      cur = [];
      curBytes = 2;
    }
    cur.push(rec);
    curBytes += lineBytes;
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

async function sendBatch(baseUrl, batch, fetchImpl) {
  const res = await fetchWithRetry(
    `${baseUrl}/v1/magpie/usage/requests`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(batch),
    },
    fetchImpl,
  );
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { ok: res.ok, status: res.status, json, text };
}

/**
 * Post usage records to Magpie (`POST /v1/magpie/usage/requests`).
 * If a batch fails with HTTP 400 due to a single bad record, bisects to isolate the bad row
 * while still admitting all valid records.
 */
export async function postUsageRecords(baseUrl, records, { fetchImpl = fetch } = {}) {
  const summary = {
    sent: records.length,
    accepted: 0,
    duplicates: 0,
    failed: [],
  };
  if (records.length === 0) return summary;

  const batches = chunkIngestBatches(records);

  async function processChunk(chunk) {
    const resp = await sendBatch(baseUrl, chunk, fetchImpl);
    if (resp.ok) {
      const accepted = Number(resp.json?.accepted ?? resp.json?.ingested ?? chunk.length);
      const duplicates = Number(resp.json?.duplicates ?? resp.json?.skipped ?? Math.max(0, chunk.length - accepted));
      summary.accepted += accepted;
      summary.duplicates += duplicates;
      return;
    }
    if (resp.status === 400 && chunk.length > 1) {
      const mid = Math.floor(chunk.length / 2);
      await processChunk(chunk.slice(0, mid));
      await processChunk(chunk.slice(mid));
      return;
    }
    if (resp.status === 400 && chunk.length === 1) {
      summary.failed.push({
        rid: chunk[0].rid,
        status: resp.status,
        error: resp.json?.error?.message || resp.text.slice(0, 300),
      });
      return;
    }
    throw new Error(
      `Magpie ingest HTTP ${resp.status}: ${resp.json?.error?.message || resp.text.slice(0, 300)}`,
    );
  }

  for (const batch of batches) {
    await processChunk(batch);
  }
  return summary;
}

/**
 * Fetch all request ledger rows belonging strictly to `this` computer (`?computer=this`).
 */
export async function fetchLocalLedgerRows(
  baseUrl,
  { period = "all", computer = "this", maxRows = 300000, fetchImpl = fetch } = {},
) {
  const rows = [];
  let offset = 0;
  let total = Infinity;

  while (offset < total && rows.length < maxRows) {
    const url =
      `${baseUrl}/v1/magpie/usage/requests?period=${encodeURIComponent(period)}` +
      `&computer=${encodeURIComponent(computer)}&limit=${LEDGER_PAGE_SIZE}&offset=${offset}`;
    const res = await fetchWithRetry(url, { method: "GET" }, fetchImpl);
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Magpie ledger GET HTTP ${res.status}: ${body.slice(0, 300)}`);
    }
    const page = await res.json();
    const pageRows = Array.isArray(page.rows) ? page.rows : [];
    total = Number.isFinite(page.total) ? page.total : rows.length + pageRows.length;
    rows.push(...pageRows);
    if (pageRows.length === 0) break;
    offset += pageRows.length;
  }

  return { total, rows, truncated: rows.length >= maxRows && offset < total };
}
