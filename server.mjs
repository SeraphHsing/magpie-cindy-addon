import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listCandidateDbFiles, normalizeOptions } from "./lib/config.mjs";
import { commitDailyGaps, computeDailyGapPreview } from "./lib/reconcile.mjs";
import { loadState, runLayer1Sync } from "./lib/sync-engine.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = path.join(ROOT, "static");
const APP_ID = "magpie-cindy-addon";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req, limitBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const ch of req) {
    total += ch.length;
    if (total > limitBytes) {
      throw Object.assign(new Error("request body too large"), { statusCode: 413 });
    }
    chunks.push(ch);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("invalid JSON body"), { statusCode: 400 });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("JSON body must be an object"), { statusCode: 400 });
  }
  return parsed;
}

function constantTimeMatch(a, b) {
  if (!a || !b) return false;
  const ba = Buffer.from(String(a), "utf8");
  const bb = Buffer.from(String(b), "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

async function probeExistingService(host, port) {
  try {
    const res = await fetch(`http://${host}:${port}/api/health`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return false;
    const j = await res.json();
    return j?.app === APP_ID;
  } catch {
    return false;
  }
}

export async function startServer(rawOptions = {}) {
  const config = normalizeOptions(rawOptions, ROOT);
  const host = process.env.HOST || "127.0.0.1";
  const pageKey = process.env.PAGE_KEY || crypto.randomBytes(24).toString("hex");

  let layer1InFlight = null;
  async function triggerLayer1(opts = {}) {
    if (layer1InFlight) return await layer1InFlight;
    layer1InFlight = runLayer1Sync(config, opts).finally(() => {
      layer1InFlight = null;
    });
    return await layer1InFlight;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${host}:${config.port}`);
      const p = url.pathname;

      if (p === "/api/health" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, app: APP_ID, machineId: config.machineId });
      }

      if (p.startsWith("/api/")) {
        const supplied = req.headers["x-cindy-addon-key"];
        if (!constantTimeMatch(supplied, pageKey)) {
          return sendJson(res, 401, { ok: false, error: "unauthorized" });
        }

        if (p === "/api/status" && req.method === "GET") {
          const state = loadState(config.stateDir);
          return sendJson(res, 200, {
            ok: true,
            config: {
              port: config.port,
              syncIntervalSec: config.syncIntervalSec,
              cindyDir: config.cindyDir,
              magpieDir: config.magpieDir,
              machineId: config.machineId,
              enableCodexIsolated: config.enableCodexIsolated,
              enableAuxiliary: config.enableAuxiliary,
              enableSubagentRuns: config.enableSubagentRuns,
              dailyGapThresholdTokens: config.dailyGapThresholdTokens,
              dbFiles: listCandidateDbFiles(config.cindyDir).map((f) => path.basename(f)),
            },
            state,
            syncing: Boolean(layer1InFlight),
          });
        }

        if (p === "/api/layer1/sync" && req.method === "POST") {
          const body = await readJsonBody(req);
          const result = await triggerLayer1({
            dryRun: Boolean(body.dryRun),
            fullRescan: Boolean(body.fullRescan),
          });
          return sendJson(res, result.ok ? 200 : 502, result);
        }

        if (p === "/api/layer2/preview" && req.method === "GET") {
          const preview = await computeDailyGapPreview(config);
          return sendJson(res, preview.ok ? 200 : 502, preview);
        }

        if (p === "/api/layer2/commit" && req.method === "POST") {
          const body = await readJsonBody(req);
          const result = await commitDailyGaps(config, {
            selectedKeys: Array.isArray(body.selectedKeys) ? body.selectedKeys : [],
            useCindyCost: Boolean(body.useCindyCost),
          });
          return sendJson(res, result.ok ? 200 : 502, result);
        }

        return sendJson(res, 404, { ok: false, error: "not found" });
      }

      if (p === "/" || p === "/index.html") {
        let html = fs.readFileSync(path.join(STATIC_DIR, "app.html"), "utf8");
        const safeKeyLiteral = JSON.stringify(pageKey).replace(/</g, "\\u003c");
        html = html.replace(
          "__MAGPIE_CINDY_KEY_SLOT__",
          `window.__KEY__=${safeKeyLiteral};`,
        );
        res.writeHead(200, {
          "Content-Type": MIME[".html"],
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      const safeRel = path.normalize(p.replace(/^\/+/, ""));
      const assetPath = path.join(STATIC_DIR, safeRel);
      if (
        !assetPath.startsWith(STATIC_DIR + path.sep) ||
        !fs.existsSync(assetPath) ||
        !fs.statSync(assetPath).isFile()
      ) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const ext = path.extname(assetPath).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME[ext] || "application/octet-stream",
        "Cache-Control": "no-store",
      });
      res.end(fs.readFileSync(assetPath));
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      sendJson(res, status, { ok: false, error: err?.message || String(err) });
    }
  });

  function startSyncTimers() {
    const startupTimer = setTimeout(() => {
      triggerLayer1().catch(() => {});
    }, 2000);
    startupTimer.unref?.();

    const intervalTimer = setInterval(() => {
      triggerLayer1().catch(() => {});
    }, config.syncIntervalSec * 1000);
    intervalTimer.unref?.();
  }

  function tryListen() {
    return new Promise((resolve, reject) => {
      const onErr = (err) => reject(err);
      server.once("error", onErr);
      server.listen(config.port, host, () => {
        server.off("error", onErr);
        const addr = server.address();
        resolve(typeof addr === "object" && addr ? addr.port : config.port);
      });
    });
  }

  let boundPort = config.port;
  try {
    boundPort = await tryListen();
    console.log(`[magpie-cindy-addon] listening on http://${host}:${boundPort}`);
    startSyncTimers();
    return boundPort;
  } catch (err) {
    if (err?.code !== "EADDRINUSE" || !(await probeExistingService(host, config.port))) {
      throw err;
    }
    // During Magpie plugin-host restarts, the previous host may still be draining for ~2s.
    // Reuse immediately so init doesn't stall, and watch to take over once it exits.
    console.log(`[magpie-cindy-addon] reusing http://${host}:${config.port}; watching for takeover`);
    let takingOver = false;
    const watch = setInterval(async () => {
      if (takingOver) return;
      takingOver = true;
      try {
        if (await probeExistingService(host, config.port)) return;
        const port = await tryListen();
        clearInterval(watch);
        console.log(`[magpie-cindy-addon] took over http://${host}:${port}`);
        startSyncTimers();
      } catch {
        // Still busy or shutting down; retry on next tick.
      } finally {
        takingOver = false;
      }
    }, 600);
    watch.unref?.();
    return config.port;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer()
    .then((port) => {
      console.log(`[magpie-cindy-addon] listening on http://127.0.0.1:${port}`);
    })
    .catch((err) => {
      console.error(`[magpie-cindy-addon] failed to start: ${err?.message || err}`);
      process.exit(1);
    });
}
