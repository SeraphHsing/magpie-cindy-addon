import { Database } from "bun:sqlite";
import http from "node:http";
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import plugin from "../index.mjs";
import { runLayer1Sync } from "../lib/sync-engine.mjs";
import { startServer } from "../server.mjs";

describe("server and sync-engine integration", () => {
  it("runs runLayer1Sync incrementally and preserves disabled extractor cursors on fullRescan", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-sync-int-"));
    const cindyDir = path.join(dir, "cindy");
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(cindyDir, { recursive: true });

    const db = new Database(path.join(cindyDir, "cindy-test.db"));
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, sdk_session_id TEXT, provider_id TEXT, agent_kind TEXT, model TEXT);
      CREATE TABLE auxiliary_usage_receipts (
        receipt_id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, model TEXT NOT NULL, source TEXT NOT NULL,
        harness TEXT NOT NULL, session_id TEXT, day TEXT NOT NULL, recorded_at INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL, cache_create_tokens INTEGER NOT NULL
      );
      CREATE TABLE subagent_runs (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, provider TEXT NOT NULL, status TEXT NOT NULL,
        model TEXT, total_tokens INTEGER, duration_ms INTEGER, cost_usd REAL,
        started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ended_at INTEGER, deleted_at INTEGER
      );
    `);
    db.prepare(
      "INSERT INTO auxiliary_usage_receipts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("a1", "xd", "deepseek-v4", "title", "auxiliary", null, "2026-12-05", 1700000001000, 100, 20, 0, 0);
    db.close();

    const posted = [];
    const mockFetch = async (url, init = {}) => {
      if (url.includes("/v1/magpie/usage?period=today")) {
        return new Response(JSON.stringify({ calls: 0 }), { status: 200 });
      }
      if (url.endsWith("/v1/magpie/usage/requests") && init.method === "POST") {
        const body = JSON.parse(init.body);
        posted.push(...body);
        return new Response(JSON.stringify({ accepted: body.length, skipped: 0 }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const baseCfg = {
      cindyDir,
      stateDir,
      machineId: "m-int",
      enableCodexIsolated: true,
      enableAuxiliary: true,
      enableSubagentRuns: true,
      gatewayCandidates: ["http://127.0.0.1:3425"],
    };

    try {
      const r1 = await runLayer1Sync(baseCfg, { fetchImpl: mockFetch });
      expect(r1.ok).toBe(true);
      expect(r1.ingest.accepted).toBe(1);
      expect(posted.length).toBe(1);

      const s1 = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
      expect(s1.totals.lastBatchAccepted).toBe(1);
      expect(s1.totals.lastBatchDuplicates).toBe(0);

      // Incremental pass emits 0
      const r2 = await runLayer1Sync(baseCfg, { fetchImpl: mockFetch });
      expect(r2.ok).toBe(true);
      expect(r2.breakdown.total).toBe(0);

      const s2 = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
      expect(s2.totals.lastBatchAccepted).toBe(0);
      expect(s2.totals.lastBatchDuplicates).toBe(0);

      // fullRescan with enableAuxiliary=false must NOT wipe saved aux cursor
      const r3 = await runLayer1Sync({ ...baseCfg, enableAuxiliary: false }, { fullRescan: true, fetchImpl: mockFetch });
      expect(r3.ok).toBe(true);

      const r4 = await runLayer1Sync(baseCfg, { fetchImpl: mockFetch });
      expect(r4.breakdown.auxiliary).toBe(0);
    } finally {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  });

  it("enforces PAGE_KEY auth, 400 invalid JSON, and 404 path traversal in plugin server", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-srv-test-"));
    const prevState = process.env.CINDY_ADDON_STATE_DIR;
    const prevKey = process.env.PAGE_KEY;
    const prevPort = process.env.PORT;
    process.env.CINDY_ADDON_STATE_DIR = tmp;
    process.env.PAGE_KEY = "test-secret-<tag>";
    process.env.PORT = "39468";

    try {
      const res = await plugin.server({}, { port: 39468, syncIntervalSec: 3600 });
      expect(res.ok).toBe(true);
      expect(res.port).toBe(39468);

      const base = `http://127.0.0.1:${res.port}`;
      const unauth = await fetch(`${base}/api/status`);
      expect(unauth.status).toBe(401);

      const auth = await fetch(`${base}/api/status`, {
        headers: { "x-cindy-addon-key": "test-secret-<tag>" },
      });
      expect(auth.status).toBe(200);

      const badJson = await fetch(`${base}/api/layer1/sync`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-cindy-addon-key": "test-secret-<tag>",
        },
        body: "{bad",
      });
      expect(badJson.status).toBe(400);

      const trav = await fetch(`${base}/../package.json`);
      expect(trav.status).toBe(404);

      const html = await fetch(`${base}/`).then((r) => r.text());
      expect(html).toContain("\\u003ctag>");

      // Magpie sandboxed iframe (opaque Origin: "null") preflight & API requests
      const preflight = await fetch(`${base}/api/status`, {
        method: "OPTIONS",
        headers: {
          Origin: "null",
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": "x-cindy-addon-key",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("null");
      expect(preflight.headers.get("access-control-allow-headers")).toContain("x-cindy-addon-key");

      const sandboxStatus = await fetch(`${base}/api/status`, {
        headers: { Origin: "null", "x-cindy-addon-key": "test-secret-<tag>" },
      });
      expect(sandboxStatus.status).toBe(200);
      expect(sandboxStatus.headers.get("access-control-allow-origin")).toBe("null");

      const loopbackStatus = await fetch(`${base}/api/status`, {
        headers: { Origin: base, "x-cindy-addon-key": "test-secret-<tag>" },
      });
      expect(loopbackStatus.status).toBe(200);
      expect(loopbackStatus.headers.get("access-control-allow-origin")).toBe(base);

      const evilApi = await fetch(`${base}/api/status`, {
        headers: { Origin: "https://evil.example", "x-cindy-addon-key": "test-secret-<tag>" },
      });
      expect(evilApi.status).toBe(403);

      const evilPage = await fetch(`${base}/`, {
        headers: { Origin: "https://evil.example" },
      });
      expect(evilPage.status).toBe(403);
    } finally {
      process.env.CINDY_ADDON_STATE_DIR = prevState;
      process.env.PAGE_KEY = prevKey;
      process.env.PORT = prevPort;
      try {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  });

  it("takes over port after a previous plugin host drains and exits", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-takeover-"));
    const prevState = process.env.CINDY_ADDON_STATE_DIR;
    process.env.CINDY_ADDON_STATE_DIR = tmp;
    const port = 39469;

    const oldHost = http.createServer((req, res) => {
      if (req.url === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, app: "magpie-cindy-addon" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => oldHost.listen(port, "127.0.0.1", r));

    try {
      const bound = await startServer({ port, syncIntervalSec: 3600 });
      expect(bound).toBe(port);

      // Simulate old plugin host shutting down after 200ms
      await new Promise((r) => setTimeout(r, 200));
      await new Promise((r) => oldHost.close(r));

      // Wait for takeover watcher (~600ms interval)
      let tookOver = false;
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 250));
        try {
          const h = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json());
          if (h?.ok && h?.machineId) {
            tookOver = true;
            break;
          }
        } catch {}
      }
      expect(tookOver).toBe(true);
    } finally {
      try { oldHost.close(); } catch {}
      process.env.CINDY_ADDON_STATE_DIR = prevState;
      try {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  });
});
