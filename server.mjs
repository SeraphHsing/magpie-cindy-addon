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

function setSecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
}

function isLoopbackOrigin(origin, boundPort) {
  if (!boundPort) return false;
  return (
    origin === `http://127.0.0.1:${boundPort}` ||
    origin === `http://localhost:${boundPort}` ||
    origin === `http://[::1]:${boundPort}`
  );
}

function isHostAllowed(req, listenHost, boundPort) {
  const raw = String(req.headers.host || "").toLowerCase();
  if (!raw) return false;
  const m = raw.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
  if (!m) return false;
  const name = m[1];
  const port = Number(m[2] || 0);
  if (name === "127.0.0.1" || name === "localhost" || name === "[::1]") {
    return true;
  }
  if (port && boundPort && port !== boundPort) return false;
  return listenHost !== "127.0.0.1" && name === listenHost.toLowerCase();
}

function applyCors(req, res, boundPort) {
  const origin = req.headers.origin;
  const allow = (value) => {
    res.setHeader("Access-Control-Allow-Origin", value);
    res.setHeader("Vary", "Origin");
    return true;
  };
  // Magpie renders plugin pages inside a sandboxed iframe (opaque Origin: "null").
  if (origin === undefined || origin === "null") {
    return allow("null");
  }
  if (isLoopbackOrigin(origin, boundPort)) {
    return allow(origin);
  }
  return false;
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
      setSecurityHeaders(res);
      const addr = server.address();
      const activePort = (typeof addr === "object" && addr?.port) || config.port;
      if (!isHostAllowed(req, host, activePort)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("invalid host");
        return;
      }

      const url = new URL(req.url || "/", `http://${host}:${activePort}`);
      const p = url.pathname;

      if (p.startsWith("/api/")) {
        if (req.method === "OPTIONS") {
          if (!applyCors(req, res, activePort)) {
            res.writeHead(403);
            res.end();
            return;
          }
          res.writeHead(204, {
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "x-cindy-addon-key, content-type",
            "Access-Control-Max-Age": "86400",
          });
          res.end();
          return;
        }

        if (!applyCors(req, res, activePort)) {
          return sendJson(res, 403, { ok: false, error: "cross-origin not allowed" });
        }

        if (p === "/api/health" && req.method === "GET") {
          return sendJson(res, 200, { ok: true, app: APP_ID, machineId: config.machineId });
        }

        const supplied = req.headers["x-cindy-addon-key"];
        if (!constantTimeMatch(supplied, pageKey)) {
          console.warn(
            `[magpie-cindy-addon] 401 ${req.method} ${p} origin=${req.headers.origin || "-"} hasKey=${supplied ? "yes" : "no"}`,
          );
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
        const origin = req.headers.origin;
        if (origin && origin !== "null" && !isLoopbackOrigin(origin, activePort)) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("cross-origin not allowed");
          return;
        }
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
