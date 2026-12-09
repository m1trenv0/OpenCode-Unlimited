const { DatabaseSync } = require("node:sqlite");
const { existsSync, mkdirSync, readFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { dirname, join } = require("node:path");

function resolveConfigDir() {
  return process.env.XDG_CONFIG_HOME
    ? join(process.env.XDG_CONFIG_HOME, "opencode")
    : join(homedir(), ".config", "opencode");
}

const CONFIG_DIR = resolveConfigDir();
const DB_FILE = join(CONFIG_DIR, "unlimited-ip.db");
const EGRESS_FILE = join(CONFIG_DIR, "unlimited-egress.json");
const RETENTION_DAYS = 7;

let initializedDay = "";

function utcDay(ms) {
  return new Date(Number(ms) || Date.now()).toISOString().slice(0, 10);
}

function nextMidnightUtc(ms) {
  const now = new Date(Number(ms) || Date.now());
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0);
}

function cleanAddress(value) {
  let text = String(value ?? "").trim().toLowerCase();
  if (!text) return "";
  if (text.startsWith("[")) {
    const end = text.indexOf("]");
    if (end > 0) text = text.slice(1, end);
  }
  const zone = text.indexOf("%");
  if (zone > 0) text = text.slice(0, zone);
  return text;
}

function cleanCountry(value) {
  const text = String(value ?? "").trim().toUpperCase();
  if (!text || text === "XX" || text === "UNKNOWN") return "";
  return text.slice(0, 8);
}

function ipv4Parts(text) {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const out = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    out.push(octet);
  }
  return out;
}

function expandGroups(list) {
  const out = [];
  for (const item of list) {
    if (!item) return null;
    if (item.includes(".")) {
      const v4 = ipv4Parts(item);
      if (!v4) return null;
      out.push(((v4[0] << 8) | v4[1]).toString(16));
      out.push(((v4[2] << 8) | v4[3]).toString(16));
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
    out.push(item);
  }
  return out;
}

function ipv6Parts(text) {
  if (!text.includes(":")) return null;
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? expandGroups(halves[0].split(":")) : [];
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = halves[1] ? expandGroups(halves[1].split(":")) : [];
  if (!tail) return null;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...Array(fill).fill("0"), ...tail];
}

function shortGroup(value) {
  const trimmed = String(value).replace(/^0+/, "");
  return trimmed || "0";
}

function blockKey(ip) {
  const text = cleanAddress(ip);
  if (!text) return "";
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (mapped) {
    const v4 = ipv4Parts(mapped[1]);
    if (v4) return v4.join(".") + "/32";
  }
  const plain = ipv4Parts(text);
  if (plain) return plain.join(".") + "/32";
  const v6 = ipv6Parts(text);
  if (v6) return v6.slice(0, 4).map(shortGroup).join(":") + "::/64";
  return "";
}

function sameBlock(left, right) {
  const a = blockKey(left);
  const b = blockKey(right);
  return Boolean(a) && a === b;
}

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_ips (
      day_utc TEXT NOT NULL,
      block TEXT NOT NULL,
      ip TEXT NOT NULL,
      country TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT '',
      org TEXT NOT NULL DEFAULT '',
      server_hostname TEXT NOT NULL DEFAULT '',
      server_id INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'used',
      seen_count INTEGER NOT NULL DEFAULT 1,
      open_count INTEGER NOT NULL DEFAULT 0,
      refused_count INTEGER NOT NULL DEFAULT 0,
      last_status INTEGER NOT NULL DEFAULT 0,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      reset_at TEXT NOT NULL,
      PRIMARY KEY (day_utc, block)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_ips_day_country ON daily_ips(day_utc, country);

    CREATE TABLE IF NOT EXISTS daily_servers (
      day_utc TEXT NOT NULL,
      hostname TEXT NOT NULL,
      server_id INTEGER NOT NULL DEFAULT 0,
      country TEXT NOT NULL DEFAULT '',
      station_ip TEXT NOT NULL DEFAULT '',
      egress_ip TEXT NOT NULL DEFAULT '',
      egress_block TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'tried',
      attempts INTEGER NOT NULL DEFAULT 1,
      last_used_at TEXT NOT NULL,
      PRIMARY KEY (day_utc, hostname)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_servers_day_country ON daily_servers(day_utc, country);

    CREATE TABLE IF NOT EXISTS location_state (
      day_utc TEXT NOT NULL,
      country TEXT NOT NULL,
      duplicate_streak INTEGER NOT NULL DEFAULT 0,
      fail_streak INTEGER NOT NULL DEFAULT 0,
      total_used INTEGER NOT NULL DEFAULT 0,
      cooldown_until INTEGER NOT NULL DEFAULT 0,
      last_used_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (day_utc, country)
    );
  `);
}

function importLegacyEgress(db, today) {
  if (!existsSync(EGRESS_FILE)) return;
  const row = db.prepare("SELECT COUNT(*) c FROM daily_ips WHERE day_utc = ?").get(today);
  if (row && Number(row.c) > 0) return;
  let raw;
  try {
    raw = JSON.parse(readFileSync(EGRESS_FILE, "utf8"));
  } catch {
    return;
  }
  if (!raw || raw.day !== today || !raw.addresses || typeof raw.addresses !== "object") return;
  const resetIso = new Date(nextMidnightUtc()).toISOString();
  const nowIso = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO daily_ips (
      day_utc, block, ip, country, city, org, server_hostname, server_id,
      status, seen_count, open_count, refused_count, last_status,
      first_seen_at, last_seen_at, reset_at
    ) VALUES (?, ?, ?, ?, '', '', '', 0, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const [key, entry] of Object.entries(raw.addresses)) {
      if (!entry || typeof entry !== "object") continue;
      const ip = cleanAddress(entry.lastIp || entry.ip || key);
      const block = blockKey(ip || key);
      if (!block) continue;
      const status = entry.spent ? "spent" : "used";
      const country = cleanCountry(entry.country);
      const seen = Math.max(1, Number(entry.seen || 1));
      const open = Math.max(0, Number(entry.open || 0));
      const refused = Math.max(0, Number(entry.refused || 0));
      const lastStatus = Number(entry.lastStatus || 0);
      const firstSeen = String(entry.firstSeen || nowIso);
      const lastSeen = String(entry.lastSeen || firstSeen);
      const resetAt = String(entry.resetAt || resetIso);
      stmt.run(today, block, ip || block, country, status, seen, open, refused, lastStatus, firstSeen, lastSeen, resetAt);
    }
    db.exec("COMMIT");
  } catch {
    try { db.exec("ROLLBACK"); } catch {}
  }
}

function pruneOldDays(db) {
  const cutoff = utcDay(Date.now() - RETENTION_DAYS * 86400000);
  db.prepare("DELETE FROM daily_ips WHERE day_utc < ?").run(cutoff);
  db.prepare("DELETE FROM daily_servers WHERE day_utc < ?").run(cutoff);
  db.prepare("DELETE FROM location_state WHERE day_utc < ?").run(cutoff);
}

function withDb(fn) {
  const dir = dirname(DB_FILE);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(DB_FILE);
  try {
    db.exec("pragma journal_mode = WAL");
    db.exec("pragma busy_timeout = 8000");
    const today = utcDay();
    if (initializedDay !== today) {
      ensureSchema(db);
      pruneOldDays(db);
      importLegacyEgress(db, today);
      initializedDay = today;
    }
    return fn(db, today);
  } finally {
    db.close();
  }
}

function checkIp(ip, options = {}) {
  const day = options.day || utcDay();
  const cleaned = cleanAddress(ip);
  const block = blockKey(cleaned);
  const midnight = nextMidnightUtc();
  const resetAt = new Date(midnight).toISOString();
  const secondsToReset = Math.max(0, Math.round((midnight - Date.now()) / 1000));
  if (!block) {
    return {
      day,
      block: "",
      ip: cleaned,
      known: false,
      usedToday: false,
      spent: false,
      status: "",
      country: "",
      city: "",
      org: "",
      serverHostname: "",
      seenCount: 0,
      openCount: 0,
      refusedCount: 0,
      firstSeenAt: "",
      lastSeenAt: "",
      resetAt,
      secondsToReset,
    };
  }
  return withDb((db) => {
    const row = db.prepare("SELECT * FROM daily_ips WHERE day_utc = ? AND block = ?").get(day, block);
    if (!row) {
      return {
        day,
        block,
        ip: cleaned,
        known: false,
        usedToday: false,
        spent: false,
        status: "",
        country: "",
        city: "",
        org: "",
        serverHostname: "",
        seenCount: 0,
        openCount: 0,
        refusedCount: 0,
        firstSeenAt: "",
        lastSeenAt: "",
        resetAt,
        secondsToReset,
      };
    }
    const status = String(row.status || "");
    return {
      day,
      block,
      ip: String(row.ip || cleaned),
      known: true,
      usedToday: status === "used" || status === "spent",
      spent: status === "spent",
      status,
      country: String(row.country || ""),
      city: String(row.city || ""),
      org: String(row.org || ""),
      serverHostname: String(row.server_hostname || ""),
      seenCount: Number(row.seen_count || 0),
      openCount: Number(row.open_count || 0),
      refusedCount: Number(row.refused_count || 0),
      lastStatus: Number(row.last_status || 0),
      firstSeenAt: String(row.first_seen_at || ""),
      lastSeenAt: String(row.last_seen_at || ""),
      resetAt: String(row.reset_at || resetAt),
      secondsToReset,
    };
  });
}

function recordIp(options = {}) {
  const cleaned = cleanAddress(options.ip);
  const block = blockKey(cleaned);
  if (!block) throw new Error("recordIp needs a valid ip");
  const httpStatus = Number(options.httpStatus || 0);
  const cc = cleanCountry(options.country);
  const city = String(options.city || "").trim().slice(0, 80);
  const org = String(options.org || "").trim().slice(0, 120);
  const serverHostname = String(options.serverHostname || "").trim().toLowerCase().slice(0, 120);
  const serverId = Number(options.serverId || 0);
  const reqStatus = String(options.status || "").trim().toLowerCase();
  const nowIso = new Date().toISOString();
  const resetAt = new Date(nextMidnightUtc()).toISOString();

  return withDb((db, day) => {
    const existing = db.prepare("SELECT * FROM daily_ips WHERE day_utc = ? AND block = ?").get(day, block);
    let nextStatus = "used";
    if (httpStatus === 429 || reqStatus === "spent") {
      nextStatus = "spent";
    } else if (existing && existing.status === "spent") {
      nextStatus = "spent";
    } else if (reqStatus === "disallowed" || reqStatus === "used") {
      nextStatus = reqStatus;
    }

    const nextCountry = cc || (existing ? String(existing.country || "") : "");
    const nextCity = city || (existing ? String(existing.city || "") : "");
    const nextOrg = org || (existing ? String(existing.org || "") : "");
    const nextServerHost = serverHostname || (existing ? String(existing.server_hostname || "") : "");
    const nextServerId = serverId || (existing ? Number(existing.server_id || 0) : 0);
    const seenCount = existing ? Number(existing.seen_count || 0) + 1 : 1;
    const openCount = (existing ? Number(existing.open_count || 0) : 0) + (httpStatus === 200 ? 1 : 0);
    const refusedCount = (existing ? Number(existing.refused_count || 0) : 0) + (httpStatus === 429 ? 1 : 0);
    const lastStatus = httpStatus > 0 ? httpStatus : (existing ? Number(existing.last_status || 0) : 0);
    const firstSeenAt = existing ? String(existing.first_seen_at || nowIso) : nowIso;

    db.prepare(`
      INSERT INTO daily_ips (
        day_utc, block, ip, country, city, org, server_hostname, server_id,
        status, seen_count, open_count, refused_count, last_status,
        first_seen_at, last_seen_at, reset_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(day_utc, block) DO UPDATE SET
        ip = excluded.ip,
        country = excluded.country,
        city = excluded.city,
        org = excluded.org,
        server_hostname = excluded.server_hostname,
        server_id = excluded.server_id,
        status = excluded.status,
        seen_count = excluded.seen_count,
        open_count = excluded.open_count,
        refused_count = excluded.refused_count,
        last_status = excluded.last_status,
        last_seen_at = excluded.last_seen_at,
        reset_at = excluded.reset_at
    `).run(
      day,
      block,
      cleaned,
      nextCountry,
      nextCity,
      nextOrg,
      nextServerHost,
      nextServerId,
      nextStatus,
      seenCount,
      openCount,
      refusedCount,
      lastStatus,
      firstSeenAt,
      nowIso,
      resetAt,
    );

    const row = db.prepare("SELECT * FROM daily_ips WHERE day_utc = ? AND block = ?").get(day, block);
    return { day, block, row };
  });
}

function recordServer(options = {}) {
  const hostname = String(options.hostname || "").trim().toLowerCase();
  if (!hostname) return null;
  const serverId = Number(options.serverId || 0);
  const cc = cleanCountry(options.country);
  const stationIp = cleanAddress(options.stationIp);
  const egressIp = cleanAddress(options.egressIp);
  const egressBlock = egressIp ? blockKey(egressIp) : "";
  const reqStatus = String(options.status || "tried").trim().toLowerCase();
  const nowIso = new Date().toISOString();

  return withDb((db, day) => {
    const existing = db.prepare("SELECT * FROM daily_servers WHERE day_utc = ? AND hostname = ?").get(day, hostname);
    let nextStatus = reqStatus;
    if (existing && existing.status === "spent" && reqStatus !== "used") {
      nextStatus = "spent";
    }
    const attempts = existing ? Number(existing.attempts || 0) + 1 : 1;
    db.prepare(`
      INSERT INTO daily_servers (
        day_utc, hostname, server_id, country, station_ip, egress_ip, egress_block,
        status, attempts, last_used_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(day_utc, hostname) DO UPDATE SET
        server_id = CASE WHEN excluded.server_id > 0 THEN excluded.server_id ELSE daily_servers.server_id END,
        country = CASE WHEN excluded.country != '' THEN excluded.country ELSE daily_servers.country END,
        station_ip = CASE WHEN excluded.station_ip != '' THEN excluded.station_ip ELSE daily_servers.station_ip END,
        egress_ip = CASE WHEN excluded.egress_ip != '' THEN excluded.egress_ip ELSE daily_servers.egress_ip END,
        egress_block = CASE WHEN excluded.egress_block != '' THEN excluded.egress_block ELSE daily_servers.egress_block END,
        status = excluded.status,
        attempts = excluded.attempts,
        last_used_at = excluded.last_used_at
    `).run(day, hostname, serverId, cc, stationIp, egressIp, egressBlock, nextStatus, attempts, nowIso);
    return db.prepare("SELECT * FROM daily_servers WHERE day_utc = ? AND hostname = ?").get(day, hostname);
  });
}

function getTriedServers(country = "") {
  const cc = cleanCountry(country);
  return withDb((db, day) => {
    const rows = cc
      ? db.prepare("SELECT hostname FROM daily_servers WHERE day_utc = ? AND country = ?").all(day, cc)
      : db.prepare("SELECT hostname FROM daily_servers WHERE day_utc = ?").all(day);
    return new Set(rows.map((r) => String(r.hostname)));
  });
}

function getTodayBlocks() {
  return withDb((db, day) => {
    const rows = db.prepare("SELECT block FROM daily_ips WHERE day_utc = ? AND status IN ('used', 'spent')").all(day);
    return new Set(rows.map((r) => String(r.block)));
  });
}

function upsertLocationState(db, day, cc) {
  db.prepare(`
    INSERT OR IGNORE INTO location_state (day_utc, country, duplicate_streak, fail_streak, total_used, cooldown_until, last_used_at)
    VALUES (?, ?, 0, 0, 0, 0, '')
  `).run(day, cc);
  return db.prepare("SELECT * FROM location_state WHERE day_utc = ? AND country = ?").get(day, cc);
}

function noteCountryDuplicate(country, options = {}) {
  const cc = cleanCountry(country);
  if (!cc) return { switchedCooldown: false, streak: 0, cooldownUntil: 0 };
  const threshold = Math.max(1, Number(options.threshold || 3));
  const cooldownMinutes = Math.max(1, Number(options.cooldownMinutes || 45));
  const nowSec = Math.floor(Date.now() / 1000);
  const nowIso = new Date().toISOString();

  return withDb((db, day) => {
    const row = upsertLocationState(db, day, cc);
    const nextStreak = Number(row.duplicate_streak || 0) + 1;
    if (nextStreak >= threshold) {
      const cooldownUntil = nowSec + cooldownMinutes * 60;
      db.prepare(`
        UPDATE location_state
        SET duplicate_streak = 0, cooldown_until = ?, last_used_at = ?
        WHERE day_utc = ? AND country = ?
      `).run(cooldownUntil, nowIso, day, cc);
      return { switchedCooldown: true, streak: nextStreak, cooldownUntil };
    }
    db.prepare(`
      UPDATE location_state
      SET duplicate_streak = ?, last_used_at = ?
      WHERE day_utc = ? AND country = ?
    `).run(nextStreak, nowIso, day, cc);
    return { switchedCooldown: false, streak: nextStreak, cooldownUntil: Number(row.cooldown_until || 0) };
  });
}

function noteCountryFailure(country, options = {}) {
  const cc = cleanCountry(country);
  if (!cc) return { switchedCooldown: false, streak: 0, cooldownUntil: 0 };
  const threshold = Math.max(1, Number(options.threshold || 3));
  const cooldownMinutes = Math.max(1, Number(options.cooldownMinutes || 30));
  const nowSec = Math.floor(Date.now() / 1000);
  const nowIso = new Date().toISOString();

  return withDb((db, day) => {
    const row = upsertLocationState(db, day, cc);
    const nextStreak = Number(row.fail_streak || 0) + 1;
    if (nextStreak >= threshold) {
      const cooldownUntil = nowSec + cooldownMinutes * 60;
      db.prepare(`
        UPDATE location_state
        SET fail_streak = 0, cooldown_until = ?, last_used_at = ?
        WHERE day_utc = ? AND country = ?
      `).run(cooldownUntil, nowIso, day, cc);
      return { switchedCooldown: true, streak: nextStreak, cooldownUntil };
    }
    db.prepare(`
      UPDATE location_state
      SET fail_streak = ?, last_used_at = ?
      WHERE day_utc = ? AND country = ?
    `).run(nextStreak, nowIso, day, cc);
    return { switchedCooldown: false, streak: nextStreak, cooldownUntil: Number(row.cooldown_until || 0) };
  });
}

function markCountryExhausted(country) {
  const cc = cleanCountry(country);
  if (!cc) return 0;
  const until = Math.floor(nextMidnightUtc() / 1000);
  const nowIso = new Date().toISOString();
  return withDb((db, day) => {
    upsertLocationState(db, day, cc);
    db.prepare(`
      UPDATE location_state
      SET duplicate_streak = 0, fail_streak = 0, cooldown_until = ?, last_used_at = ?
      WHERE day_utc = ? AND country = ?
    `).run(until, nowIso, day, cc);
    return until;
  });
}

function noteCountrySuccess(country) {
  const cc = cleanCountry(country);
  if (!cc) return null;
  const nowIso = new Date().toISOString();
  return withDb((db, day) => {
    const row = upsertLocationState(db, day, cc);
    const totalUsed = Number(row.total_used || 0) + 1;
    db.prepare(`
      UPDATE location_state
      SET duplicate_streak = 0, fail_streak = 0, total_used = ?, cooldown_until = 0, last_used_at = ?
      WHERE day_utc = ? AND country = ?
    `).run(totalUsed, nowIso, day, cc);
    return db.prepare("SELECT * FROM location_state WHERE day_utc = ? AND country = ?").get(day, cc);
  });
}

function pickCountryOrder(allowedCountries = ["BE", "NL", "DE", "DK"], priorityCountry = "BE") {
  const list = [];
  const seen = new Set();
  for (const item of Array.isArray(allowedCountries) ? allowedCountries : []) {
    const cc = cleanCountry(item);
    if (cc && !seen.has(cc)) {
      seen.add(cc);
      list.push(cc);
    }
  }
  if (!list.length) return [];
  const prio = cleanCountry(priorityCountry);
  const nowSec = Math.floor(Date.now() / 1000);

  return withDb((db, day) => {
    const rows = db.prepare("SELECT * FROM location_state WHERE day_utc = ?").all(day);
    const stateMap = new Map(rows.map((r) => [String(r.country), r]));
    const ready = [];
    const cooled = [];
    for (const cc of list) {
      const row = stateMap.get(cc);
      const until = row ? Number(row.cooldown_until || 0) : 0;
      if (until > nowSec) {
        cooled.push({ cc, until });
      } else {
        ready.push(cc);
      }
    }
    if (prio && ready.includes(prio)) {
      const idx = ready.indexOf(prio);
      if (idx > 0) {
        ready.splice(idx, 1);
        ready.unshift(prio);
      }
    }
    cooled.sort((a, b) => a.until - b.until);
    return [...ready, ...cooled.map((c) => c.cc)];
  });
}

function listToday() {
  return withDb((db, day) => {
    return db.prepare("SELECT * FROM daily_ips WHERE day_utc = ? ORDER BY last_seen_at DESC").all(day);
  });
}

function getStats(allowedCountries = ["BE", "NL", "DE", "DK"]) {
  const allowed = [];
  const seen = new Set();
  for (const item of Array.isArray(allowedCountries) ? allowedCountries : []) {
    const cc = cleanCountry(item);
    if (cc && !seen.has(cc)) {
      seen.add(cc);
      allowed.push(cc);
    }
  }
  const midnight = nextMidnightUtc();
  const resetAt = new Date(midnight).toISOString();
  const secondsToReset = Math.max(0, Math.round((midnight - Date.now()) / 1000));
  const nowSec = Math.floor(Date.now() / 1000);

  return withDb((db, day) => {
    const ipRows = db.prepare("SELECT * FROM daily_ips WHERE day_utc = ?").all(day);
    const serverRows = db.prepare("SELECT country, COUNT(*) c FROM daily_servers WHERE day_utc = ? GROUP BY country").all(day);
    const locRows = db.prepare("SELECT * FROM location_state WHERE day_utc = ?").all(day);

    const serverMap = new Map(serverRows.map((r) => [String(r.country), Number(r.c || 0)]));
    const locMap = new Map(locRows.map((r) => [String(r.country), r]));

    let usedIps = 0;
    let spentIps = 0;
    let disallowedIps = 0;
    const countryCounts = new Map();

    for (const row of ipRows) {
      const status = String(row.status || "");
      if (status === "spent") spentIps += 1;
      else if (status === "used") usedIps += 1;
      else if (status === "disallowed") disallowedIps += 1;

      const cc = String(row.country || "");
      if (cc) {
        const entry = countryCounts.get(cc) || { used: 0, spent: 0 };
        if (status === "used" || status === "spent") entry.used += 1;
        if (status === "spent") entry.spent += 1;
        countryCounts.set(cc, entry);
      }
    }

    const countries = allowed.map((cc) => {
      const counts = countryCounts.get(cc) || { used: 0, spent: 0 };
      const loc = locMap.get(cc);
      const until = loc ? Number(loc.cooldown_until || 0) : 0;
      return {
        country: cc,
        used: counts.used,
        spent: counts.spent,
        serversTried: serverMap.get(cc) || 0,
        duplicateStreak: loc ? Number(loc.duplicate_streak || 0) : 0,
        failStreak: loc ? Number(loc.fail_streak || 0) : 0,
        cooldownRemainingSec: until > nowSec ? until - nowSec : 0,
      };
    });

    return {
      day,
      dbFile: DB_FILE,
      secondsToReset,
      resetAt,
      totalIps: ipRows.length,
      usedIps: usedIps + spentIps,
      spentIps,
      disallowedIps,
      countries,
    };
  });
}

function clearToday() {
  return withDb((db, day) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM daily_ips WHERE day_utc = ?").run(day);
      db.prepare("DELETE FROM daily_servers WHERE day_utc = ?").run(day);
      db.prepare("DELETE FROM location_state WHERE day_utc = ?").run(day);
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    return { cleared: true, day, dbFile: DB_FILE };
  });
}

function main() {
  const [action, arg] = process.argv.slice(2);
  try {
    if (!action || action === "stats") {
      console.log(JSON.stringify(getStats(), null, 2));
      return;
    }
    if (action === "check") {
      if (!arg) throw new Error("check needs an ip");
      console.log(JSON.stringify(checkIp(arg), null, 2));
      return;
    }
    if (action === "list") {
      console.log(JSON.stringify(listToday(), null, 2));
      return;
    }
    if (action === "clear") {
      console.log(JSON.stringify(clearToday(), null, 2));
      return;
    }
    console.log(JSON.stringify({ error: "unknown action: " + action }));
    process.exitCode = 2;
  } catch (error) {
    console.log(JSON.stringify({ error: String(error && error.message ? error.message : error) }));
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = {
  DB_FILE,
  utcDay,
  nextMidnightUtc,
  cleanAddress,
  cleanCountry,
  blockKey,
  sameBlock,
  checkIp,
  recordIp,
  recordServer,
  getTriedServers,
  getTodayBlocks,
  noteCountryDuplicate,
  noteCountryFailure,
  markCountryExhausted,
  noteCountrySuccess,
  pickCountryOrder,
  listToday,
  getStats,
  clearToday,
};
