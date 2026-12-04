import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let cachedBunSqlite = null;
async function loadSqlite() {
  if (!cachedBunSqlite) {
    cachedBunSqlite = await import("bun:sqlite");
  }
  return cachedBunSqlite.Database;
}

function copySnapshot(dbPath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-addon-db-"));
  const base = path.basename(dbPath);
  const target = path.join(dir, base);
  fs.copyFileSync(dbPath, target);
  for (const suffix of ["-wal", "-shm"]) {
    const side = `${dbPath}${suffix}`;
    if (fs.existsSync(side)) {
      try {
        fs.copyFileSync(side, `${target}${suffix}`);
      } catch {}
    }
  }
  return { dir, target };
}

function isLockError(err) {
  const msg = String(err?.message || err || "").toLowerCase();
  return msg.includes("busy") || msg.includes("locked") || msg.includes("ebusy");
}

/**
 * Open a Cindy SQLite DB in strict read-only mode.
 * Falls back to a temp WAL snapshot copy if Windows holds an incompatible lock.
 */
export async function openCindyDbReadonly(dbPath) {
  const Database = await loadSqlite();
  let snapshotDir = "";
  let db = null;

  let tables = new Set();

  try {
    db = new Database(dbPath, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout = 2000;");
    } catch {}
    tables = new Set(
      db
        .query("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name),
    );
  } catch (err) {
    try {
      db?.close();
    } catch {}
    if (!isLockError(err)) throw err;
    const snap = copySnapshot(dbPath);
    snapshotDir = snap.dir;
    try {
      db = new Database(snap.target, { readonly: true });
      tables = new Set(
        db
          .query("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((r) => r.name),
      );
    } catch (snapErr) {
      try {
        db?.close();
      } catch {}
      try {
        fs.rmSync(snapshotDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
      throw snapErr;
    }
  }

  return {
    path: dbPath,
    usedSnapshot: Boolean(snapshotDir),
    hasTable(name) {
      return tables.has(name);
    },
    all(sql, ...params) {
      return db.query(sql).all(...params);
    },
    get(sql, ...params) {
      return db.query(sql).get(...params);
    },
    close() {
      try {
        db.close();
      } catch {}
      if (snapshotDir) {
        try {
          fs.rmSync(snapshotDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        } catch {}
      }
    },
  };
}

/**
 * Run `fn` across opened Cindy DB handles and guarantee cleanup.
 */
export async function withCindyDbs(dbPaths, fn) {
  const opened = [];
  try {
    for (const p of dbPaths) {
      if (!fs.existsSync(p)) continue;
      opened.push(await openCindyDbReadonly(p));
    }
    return await fn(opened);
  } finally {
    for (const h of opened) {
      h.close();
    }
  }
}
