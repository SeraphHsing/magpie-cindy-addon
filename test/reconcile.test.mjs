import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commitDailyGaps, computeClampedDelta, computeDailyGapPreview } from "../lib/reconcile.mjs";
import { splitUsageIntoIngestChunks, toLocalDay } from "../lib/util.mjs";

describe("reconcile Layer 2", () => {
  it("clamps per-dimension delta so total delta never exceeds cindyTotal - magpieTotal", () => {
    const cindy = { in: 10000, out: 1000, cache_read: 5000, cache_write: 0, costUsd: 1.5 };
    const magpie = { in: 5000, out: 1000, cache_read: 8000, cache_write: 0, costUsd: 1.0 };
    // totalDelta = 16000 - 14000 = 2000 (even though raw in diff is 5000)
    const d = computeClampedDelta(cindy, magpie, 100);
    expect(d).not.toBeNull();
    expect(d.total).toBe(2000);
    expect(d.in).toBe(2000);
  });

  it("splits >100M token days cleanly to respect Magpie ingestMaxTokens", () => {
    const chunks = splitUsageIntoIngestChunks({
      in: 5_000_000,
      out: 200_000,
      cache_read: 220_000_000,
      cache_write: 0,
      reasoning: 0,
    });
    expect(chunks.length).toBe(3);
    const totalCr = chunks.reduce((a, b) => a + b.cache_read, 0);
    expect(totalCr).toBe(220_000_000);
    for (const ch of chunks) {
      expect(ch.cache_read).toBeLessThanOrEqual(100_000_000);
    }
  });

  it("previews positive gaps against local (?computer=this) ledger and commits only selected rows", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-rec-test-"));
    const cindyDir = path.join(dir, "cindy");
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(cindyDir, { recursive: true });

    const db = new Database(path.join(cindyDir, "cindy-owner1.db"));
    db.exec(`
      CREATE TABLE daily_model_usage (
        day TEXT NOT NULL,
        agent_kind TEXT NOT NULL,
        model TEXT NOT NULL,
        cost_usd REAL DEFAULT 0,
        cost_amount REAL NOT NULL DEFAULT 0,
        cost_currency TEXT NOT NULL DEFAULT 'USD',
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_create_tokens INTEGER NOT NULL DEFAULT 0
      );
    `);
    const ins = db.prepare("INSERT INTO daily_model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    // Covered completely by Magpie ledger
    ins.run("2026-12-04", "codex", "gpt-6.2-sol", 2.0, 2.0, "USD", 50000, 4000, 100000, 0);
    // Covered by Magpie under agent "cindy"
    ins.run("2026-12-04", "pi", "grok-4.7", 1.5, 1.5, "USD", 20000, 3000, 80000, 0);
    // Partially covered by Magpie antigravity -tiered-high variant (>100M delta splits into 2 chunks)
    ins.run("2026-12-05", "acp", 'acp-model:["gemini-4-hydrogen",null]', 0, 0, "CNY", 150000, 8000, 160000000, 0);
    // Missing in Magpie ledger: claude-code
    ins.run("2026-11-24", "claude-code", "claude-sonnet-4-6#billing=subscription", 1.2, 1.2, "USD", 240000, 7000, 980000, 0);
    db.close();

    const localNoon1204 = new Date(2026, 11, 4, 12, 0, 0).toISOString();
    const localNoon1205 = new Date(2026, 11, 5, 12, 0, 0).toISOString();
    expect(toLocalDay(localNoon1204)).toBe("2026-12-04");

    const postedBatches = [];
    const mockFetch = async (url, init = {}) => {
      if (url.includes("/v1/magpie/usage?period=today")) {
        return new Response(JSON.stringify({ calls: 1 }), { status: 200 });
      }
      if (url.includes("/v1/magpie/usage/requests") && (init.method || "GET") === "GET") {
        expect(url).toContain("computer=this");
        return new Response(
          JSON.stringify({
            total: 3,
            rows: [
              {
                t: localNoon1204,
                agent: "codex",
                model: "gpt-6.2-sol",
                in: 50000,
                out: 4000,
                cache_read: 100000,
                cache_write: 0,
                cost: 2.0,
              },
              {
                t: localNoon1204,
                agent: "cindy",
                model: "grok-4.7",
                in: 20000,
                out: 3000,
                cache_read: 80000,
                cache_write: 0,
                cost: 1.5,
              },
              {
                t: localNoon1205,
                agent: "antigravity",
                model: "gemini-4-hydrogen-tiered-high",
                in: 50000,
                out: 3000,
                cache_read: 50000000,
                cache_write: 0,
                cost: 0,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/magpie/usage/requests") && init.method === "POST") {
        const body = JSON.parse(init.body);
        postedBatches.push(body);
        return new Response(
          JSON.stringify({
            accepted: body.length,
            skipped: 0,
            records: body.map((r, i) => ({ index: i, rid: r.rid, status: "accepted" })),
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const config = {
      cindyDir,
      stateDir,
      machineId: "m123",
      dailyGapThresholdTokens: 1000,
      gatewayCandidates: ["http://127.0.0.1:3425"],
    };

    try {
      const preview = await computeDailyGapPreview(config, { fetchImpl: mockFetch });
      expect(preview.ok).toBe(true);
      expect(preview.items.length).toBe(2);
      expect(preview.items[0].day).toBe("2026-12-05");
      expect(preview.items[0].agent).toBe("agy");
      expect(preview.items[0].model).toBe("gemini-4-hydrogen");

      expect(preview.items[1].day).toBe("2026-11-24");
      expect(preview.items[1].agent).toBe("claude");
      expect(preview.items[1].model).toBe("claude-sonnet-4-6");

      // Guard: empty selectedKeys without commitAll writes nothing
      const noop = await commitDailyGaps(config, { selectedKeys: [], fetchImpl: mockFetch });
      expect(noop.committedItems).toBe(0);
      expect(postedBatches.length).toBe(0);

      // Commit only 2026-12-05 ACP item (>100M cache_read splits into 2 records!)
      const res = await commitDailyGaps(config, {
        selectedKeys: [preview.items[0].key],
        useCindyCost: false,
        fetchImpl: mockFetch,
      });
      expect(res.ok).toBe(true);
      expect(res.committedItems).toBe(1);
      expect(res.ingest.accepted).toBe(2);
      expect(postedBatches[0][0].provider).toBe("cindy-reconcile");
      expect(postedBatches[0][0].served).toBe("gemini-4-hydrogen");
      expect(postedBatches[0][0].cost).toBeUndefined();
    } finally {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  });
});
