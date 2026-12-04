import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanIsolatedCodex } from "../lib/codex-scanner.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cindy-codex-test-"));
}

describe("scanIsolatedCodex", () => {
  it("parses isolated codex-home and codex-accounts, subtracts cache from input, dedups ticks, and skips magpie sessions", () => {
    const dir = makeTempDir();
    try {
      // Should be skipped: session_index.jsonl
      fs.mkdirSync(path.join(dir, "codex-home", "sessions", "2026", "12"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "codex-home", "session_index.jsonl"),
        JSON.stringify({ id: "idx" }) + "\n",
      );

      // Valid non-magpie rollout with duplicate token_count tick + second incremental turn
      const rolloutA = path.join(
        dir,
        "codex-home",
        "sessions",
        "2026",
        "12",
        "rollout-2026-12-01T10-00-00-11111111-1111-1111-1111-111111111111.jsonl",
      );
      fs.writeFileSync(
        rolloutA,
        [
          JSON.stringify({
            timestamp: "2026-12-01T02:00:00.000Z",
            type: "session_meta",
            payload: { id: "11111111-1111-1111-1111-111111111111", model_provider: "cindy_openai" },
          }),
          JSON.stringify({
            timestamp: "2026-12-01T02:00:01.000Z",
            type: "turn_context",
            payload: { model: "gpt-6.2-sol" },
          }),
          JSON.stringify({
            timestamp: "2026-12-01T02:00:05.000Z",
            ordinal: 3,
            type: "event_msg",
            payload: {
              type: "token_count",
              info: {
                total_token_usage: {
                  input_tokens: 1000,
                  cached_input_tokens: 400,
                  cache_write_input_tokens: 100,
                  output_tokens: 250,
                  reasoning_output_tokens: 50,
                },
                last_token_usage: {
                  input_tokens: 1000,
                  cached_input_tokens: 400,
                  cache_write_input_tokens: 100,
                  output_tokens: 250,
                  reasoning_output_tokens: 50,
                },
              },
            },
          }),
          // Duplicate tick with identical totals -> must be skipped!
          JSON.stringify({
            timestamp: "2026-12-01T02:00:06.000Z",
            ordinal: 4,
            type: "event_msg",
            payload: {
              type: "token_count",
              info: {
                total_token_usage: {
                  input_tokens: 1000,
                  cached_input_tokens: 400,
                  cache_write_input_tokens: 100,
                  output_tokens: 250,
                  reasoning_output_tokens: 50,
                },
                last_token_usage: {
                  input_tokens: 1000,
                  cached_input_tokens: 400,
                  cache_write_input_tokens: 100,
                  output_tokens: 250,
                  reasoning_output_tokens: 50,
                },
              },
            },
          }),
          // Second turn: cumulative delta (2500-1000=1500 raw input, 900-400=500 cached -> 1000 net in)
          JSON.stringify({
            timestamp: "2026-12-01T02:01:00.000Z",
            ordinal: 5,
            type: "event_msg",
            payload: {
              type: "token_count",
              info: {
                total_token_usage: {
                  input_tokens: 2500,
                  cached_input_tokens: 900,
                  cache_write_input_tokens: 100,
                  output_tokens: 450,
                  reasoning_output_tokens: 90,
                },
              },
            },
          }),
        ].join("\n") + "\n",
      );

      // Should be skipped: SQLite sessions map says magpie-11112222
      const rolloutMagpieDb = path.join(
        dir,
        "codex-home",
        "sessions",
        "2026",
        "12",
        "rollout-2026-12-01T11-00-00-22222222-2222-2222-2222-222222222222.jsonl",
      );
      fs.writeFileSync(
        rolloutMagpieDb,
        [
          JSON.stringify({
            timestamp: "2026-12-01T03:00:00.000Z",
            type: "session_meta",
            payload: { id: "22222222-2222-2222-2222-222222222222", model_provider: "cindy_gateway" },
          }),
          JSON.stringify({
            timestamp: "2026-12-01T03:00:05.000Z",
            ordinal: 2,
            type: "event_msg",
            payload: {
              type: "token_count",
              info: {
                total_token_usage: { input_tokens: 5000, cached_input_tokens: 0, output_tokens: 100 },
              },
            },
          }),
        ].join("\n") + "\n",
      );

      // codex-accounts/<owner>/xai/archived_sessions
      const accArchDir = path.join(dir, "codex-accounts", "owner1", "xai", "archived_sessions");
      fs.mkdirSync(accArchDir, { recursive: true });
      fs.writeFileSync(
        path.join(accArchDir, "rollout-33333333-3333-3333-3333-333333333333.jsonl"),
        [
          JSON.stringify({
            timestamp: "2026-12-01T04:00:00.000Z",
            type: "session_meta",
            payload: { id: "33333333-3333-3333-3333-333333333333", model_provider: "cindy_gateway" },
          }),
          JSON.stringify({
            timestamp: "2026-12-01T04:00:01.000Z",
            type: "turn_context",
            payload: { model: "grok-4.7" },
          }),
          JSON.stringify({
            timestamp: "2026-12-01T04:00:02.000Z",
            ordinal: 2,
            type: "event_msg",
            payload: {
              type: "token_count",
              info: {
                total_token_usage: { input_tokens: 900, cached_input_tokens: 200, output_tokens: 50 },
              },
            },
          }),
        ].join("\n") + "\n",
      );

      const sessionProviderMap = new Map([
        ["22222222-2222-2222-2222-222222222222", "magpie-11112222"],
      ]);

      const res1 = scanIsolatedCodex({
        cindyDir: dir,
        machineId: "m1234",
        sessionProviderMap,
      });

      expect(res1.stats.skippedGatewayFiles).toBe(1);
      expect(res1.records.length).toBe(3);

      const openaiRecs = res1.records.filter((r) => r.provider === "openai");
      const xaiRecs = res1.records.filter((r) => r.provider === "xai");
      expect(openaiRecs.length).toBe(2);
      expect(xaiRecs.length).toBe(1);

      expect(openaiRecs[0].in).toBe(500); // 1000 - 400 - 100
      expect(openaiRecs[0].cache_read).toBe(400);
      expect(openaiRecs[0].cache_write).toBe(100);
      expect(openaiRecs[0].out).toBe(250);
      expect(openaiRecs[0].reasoning).toBe(50);

      expect(openaiRecs[1].in).toBe(1000); // 1500 - 500 - 0
      expect(openaiRecs[1].out).toBe(200);

      expect(xaiRecs[0].model).toBe("grok-4.7");
      expect(xaiRecs[0].in).toBe(700);

      // Second incremental scan with saved cursors emits 0 records
      const res2 = scanIsolatedCodex({
        cindyDir: dir,
        machineId: "m1234",
        sessionProviderMap,
        fileCursorMap: res1.nextCursors,
      });
      expect(res2.records.length).toBe(0);
      expect(res2.stats.unchangedFiles).toBe(3);

      // Appending a new line only emits the new event
      fs.appendFileSync(
        rolloutA,
        JSON.stringify({
          timestamp: "2026-12-01T02:02:00.000Z",
          ordinal: 6,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 3000,
                cached_input_tokens: 900,
                cache_write_input_tokens: 100,
                output_tokens: 550,
                reasoning_output_tokens: 90,
              },
            },
          },
        }) + "\n",
      );
      const res3 = scanIsolatedCodex({
        cindyDir: dir,
        machineId: "m1234",
        sessionProviderMap,
        fileCursorMap: res2.nextCursors,
      });
      expect(res3.records.length).toBe(1);
      expect(res3.records[0].in).toBe(500);
      expect(res3.records[0].out).toBe(100);

      // Archiving rolloutA from sessions/ to archived_sessions/ must keep stable cursor & identical rid
      const archivedDir = path.join(dir, "codex-home", "archived_sessions");
      fs.mkdirSync(archivedDir, { recursive: true });
      const archivedA = path.join(archivedDir, path.basename(rolloutA));
      fs.renameSync(rolloutA, archivedA);

      const res4 = scanIsolatedCodex({
        cindyDir: dir,
        machineId: "m1234",
        sessionProviderMap,
        fileCursorMap: res3.nextCursors,
      });
      expect(res4.records.length).toBe(0);
      expect(res4.stats.unchangedFiles).toBe(3);

      // Full ignoreCursors rescan after archive must still produce the exact same rid
      const res5 = scanIsolatedCodex({
        cindyDir: dir,
        machineId: "m1234",
        sessionProviderMap,
        ignoreCursors: true,
      });
      const ridsBefore = res1.records
        .filter((r) => r.provider === "openai")
        .map((r) => r.rid);
      const ridsAfter = res5.records
        .filter((r) => r.provider === "openai")
        .map((r) => r.rid);
      expect(ridsAfter.slice(0, 2)).toEqual(ridsBefore);
      expect(res5.records[0].served).toBe(res5.records[0].model);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
