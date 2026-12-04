import { describe, expect, it } from "bun:test";
import { chunkIngestBatches, fetchLocalLedgerRows, postUsageRecords } from "../lib/magpie-client.mjs";

describe("magpie-client", () => {
  it("chunks batches strictly under 5000 records", () => {
    const recs = Array.from({ length: 12050 }, (_, i) => ({
      t: "2026-12-01T00:00:00.000Z",
      agent: "codex",
      provider: "openai",
      model: "gpt-6.2-sol",
      status: 200,
      rid: `r-${i}`,
    }));
    const batches = chunkIngestBatches(recs, 5000);
    expect(batches.length).toBe(3);
    expect(batches[0].length).toBe(5000);
    expect(batches[2].length).toBe(2050);
  });

  it("isolates a single 400 bad record via bisection while preserving good records", async () => {
    const recs = [
      { rid: "good-1", t: "2026-12-01T00:00:00Z", agent: "codex", provider: "openai", model: "m", status: 200 },
      { rid: "bad-2", t: "1990-01-01T00:00:00Z", agent: "codex", provider: "openai", model: "m", status: 200 },
      { rid: "good-3", t: "2026-12-01T00:00:00Z", agent: "codex", provider: "openai", model: "m", status: 200 },
    ];

    const mockFetch = async (_url, init) => {
      const batch = JSON.parse(init.body);
      const badIdx = batch.findIndex((r) => r.rid === "bad-2");
      if (badIdx >= 0) {
        return new Response(JSON.stringify({ error: { message: "too early", index: badIdx } }), { status: 400 });
      }
      return new Response(
        JSON.stringify({ accepted: batch.length, skipped: 0 }),
        { status: 200 },
      );
    };

    const res = await postUsageRecords("http://127.0.0.1:3425", recs, { fetchImpl: mockFetch });
    expect(res.accepted).toBe(2);
    expect(res.failed.length).toBe(1);
    expect(res.failed[0].rid).toBe("bad-2");
  });

  it("paginates GET /v1/magpie/usage/requests and retries 503", async () => {
    let calls = 0;
    const mockFetch = async (url) => {
      calls++;
      if (calls === 1) {
        return new Response("busy", { status: 503, headers: { "Retry-After": "0" } });
      }
      const u = new URL(url);
      const offset = Number(u.searchParams.get("offset") || "0");
      if (offset === 0) {
        return new Response(JSON.stringify({ total: 3, rows: [{ rid: "1" }, { rid: "2" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ total: 3, rows: [{ rid: "3" }] }), { status: 200 });
    };

    const out = await fetchLocalLedgerRows("http://127.0.0.1:3425", { fetchImpl: mockFetch });
    expect(out.total).toBe(3);
    expect(out.rows.length).toBe(3);
    expect(calls).toBe(3);
  });
});
