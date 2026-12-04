import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openCindyDbReadonly } from "../lib/cindy-db.mjs";
import {
  buildSessionProviderMap,
  discoverPiSessionIds,
  extractAuxiliaryReceipts,
  extractSubagentRuns,
} from "../lib/db-extractors.mjs";

function makeTempCindyFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-db-test-"));
  const dbPath = path.join(dir, "cindy-test.db");
  const rw = new Database(dbPath);
  rw.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      sdk_session_id TEXT,
      provider_id TEXT,
      agent_kind TEXT,
      model TEXT
    );
    CREATE TABLE auxiliary_usage_receipts (
      receipt_id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      model TEXT NOT NULL,
      source TEXT NOT NULL,
      harness TEXT NOT NULL,
      session_id TEXT,
      day TEXT NOT NULL,
      recorded_at INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL,
      cache_create_tokens INTEGER NOT NULL
    );
    CREATE TABLE subagent_runs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      model TEXT,
      total_tokens INTEGER,
      duration_ms INTEGER,
      cost_usd REAL,
      started_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      ended_at INTEGER,
      deleted_at INTEGER
    );
  `);

  rw.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)").run(
    "sess-xai",
    "sdk-xai",
    "xai-33334444",
    "pi",
    "grok-4.7",
  );
  rw.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)").run(
    "sess-magpie",
    "sdk-magpie",
    "magpie-11112222",
    "pi",
    "grok-4.7",
  );

  const insAux = rw.prepare(
    "INSERT INTO auxiliary_usage_receipts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insAux.run("aux-1", "xd", "deepseek/deepseek-v4-flash", "prompt-prediction", "auxiliary", "sess-xai", "2026-12-05", 1700000001000, 100, 20, 0, 0);
  insAux.run("aux-2", "magpie-1234", "gpt-5", "title", "unknown", "sess-magpie", "2026-12-05", 1700000002000, 50, 10, 0, 0);

  const insSub = rw.prepare(
    "INSERT INTO subagent_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  // Kept: orphaned pi subagent run
  insSub.run("sub-pi-orphan", "sess-xai", "pi", "completed", "grok-4.7", 800000, 12000, 0.55, 1700000001000, 1700000005000, 1700000005000, null);
  // Skipped: pi session exists in pi-agent-home
  insSub.run("sub-pi-file", "existing-pi-uuid", "pi", "completed", "grok-4.7", 50000, 1000, 0.05, 1700000001000, 1700000006000, 1700000006000, null);
  // Skipped: codex (covered by codex scanner)
  insSub.run("sub-codex", "sess-xai", "codex", "completed", "gpt-6.2-sol", 90000, 2000, null, 1700000001000, 1700000007000, 1700000007000, null);
  // Skipped: parent session uses magpie provider
  insSub.run("sub-magpie-parent", "sess-magpie", "pi", "completed", "grok-4.7", 70000, 2000, 0.1, 1700000001000, 1700000008000, 1700000008000, null);
  // Kept: acp subagent
  insSub.run("sub-acp", "sess-xai", "acp", "completed", "gemini-4-hydrogen", 120000, 3000, null, 1700000001000, 1700000009000, 1700000009000, null);

  rw.close();

  const piSessDir = path.join(dir, "pi-agent-home", "sessions");
  fs.mkdirSync(piSessDir, { recursive: true });
  fs.writeFileSync(path.join(piSessDir, "2026-12-01_existing-pi-uuid.jsonl"), "");

  return { dir, dbPath };
}

describe("db-extractors", () => {
  it("extracts auxiliary receipts and non-gateway subagents without double counting", async () => {
    const { dir, dbPath } = makeTempCindyFixture();
    const db = await openCindyDbReadonly(dbPath);
    try {
      const sessionProviderMap = buildSessionProviderMap([db]);
      const piSessionIds = discoverPiSessionIds(dir);

      const aux = extractAuxiliaryReceipts({ db, machineId: "hostA", afterRecordedAt: 0 });
      expect(aux.skippedGateway).toBe(1);
      expect(aux.records.length).toBe(1);
      expect(aux.records[0].agent).toBe("cindy-aux");
      expect(aux.records[0].provider).toBe("cindy");
      expect(aux.records[0].model).toBe("deepseek/deepseek-v4-flash");
      expect(aux.records[0].served).toBe("deepseek-v4-flash");
      expect(aux.records[0].rid).toBe("cindy:hostA:aux:aux-1");
      expect(aux.maxRecordedAt).toBe(1700000002000);

      // Second incremental pass gets 0
      const aux2 = extractAuxiliaryReceipts({ db, machineId: "hostA", afterRecordedAt: aux.nextCursor });
      expect(aux2.records.length).toBe(0);

      // Insert a second non-magpie aux row with the EXACT same millisecond timestamp (maxRecordedAt)
      // and a lexicographically smaller ID -> must NOT be skipped!
      const rw2 = new Database(dbPath);
      rw2.prepare(
        "INSERT INTO auxiliary_usage_receipts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("aux-0-same-ms", "xd", "deepseek/deepseek-v4-flash", "title", "auxiliary", "sess-xai", "2026-12-05", aux.maxRecordedAt, 42, 8, 0, 0);
      rw2.close();

      const aux3 = extractAuxiliaryReceipts({ db, machineId: "hostA", afterRecordedAt: aux.nextCursor });
      expect(aux3.records.length).toBe(1);
      expect(aux3.records[0].provider).toBe("cindy");
      expect(aux3.records[0].rid).toBe("cindy:hostA:aux:aux-0-same-ms");

      const sub = extractSubagentRuns({
        db,
        machineId: "hostA",
        sessionProviderMap,
        piSessionIds,
        afterCompletedAt: 0,
      });
      expect(sub.skipped).toBe(3);
      expect(sub.records.length).toBe(2);
      expect(sub.records[0].provider).toBe("xai-33334444");
      expect(sub.records[0].rid).toBe("cindy:hostA:subagent:sub-pi-orphan");
      expect(sub.records[0].served).toBe("grok-4.7");
      expect(sub.records[0].cost).toBe(0.55);
      expect(sub.records[1].agent).toBe("agy");
      expect(sub.records[1].served).toBe("gemini-4-hydrogen");
      expect(sub.records[1].rid).toBe("cindy:hostA:subagent:sub-acp");
    } finally {
      db.close();
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  });
});
