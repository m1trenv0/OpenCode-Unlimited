const { spawnSync } = require("node:child_process");
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { dirname, join } = require("node:path");
const ipDb = require("./ip-db.js");

const COUNTRY_META = {
  BE: { code: "BE", nordId: 21, name: "Belgium", slug: "belgium", aliases: ["be", "belgium"] },
  NL: { code: "NL", nordId: 153, name: "Netherlands", slug: "netherlands", aliases: ["nl", "netherlands", "holland"] },
  DE: { code: "DE", nordId: 81, name: "Germany", slug: "germany", aliases: ["de", "germany", "deutschland"] },
  DK: { code: "DK", nordId: 58, name: "Denmark", slug: "denmark", aliases: ["dk", "denmark"] },
};

const DEFAULT_ALLOWED = ["BE", "NL", "DE", "DK"];
const DEFAULT_PRIORITY = "BE";
const SERVER_CACHE_TTL_MS = 30 * 60 * 1000;
const TRACE_URL = "https://cloudflare.com/cdn-cgi/trace";
const IPIFY_URL = "https://api.ipify.org";
const IPINFO_URL = "https://ipinfo.io/json";

function resolveConfigDir() {
  return process.env.XDG_CONFIG_HOME
    ? join(process.env.XDG_CONFIG_HOME, "opencode")
    : join(homedir(), ".config", "opencode");
}

const CONFIG_DIR = resolveConfigDir();
const UNLIMITED_FILE = join(CONFIG_DIR, "unlimited.json");
const SERVERS_CACHE_FILE = join(CONFIG_DIR, "unlimited-nordvpn-servers.json");

function sleepSync(ms) {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (!waitMs) return;
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, waitMs);
  } catch {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {}
  }
}

function readJson(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function writeJson(file, payload) {
  const dir = dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(payload, null, 2) + "\n", "utf8");
}

function resolveCountryToken(raw) {
  const token = String(raw || "").trim().toLowerCase();
  if (!token) return "";
  for (const meta of Object.values(COUNTRY_META)) {
    if (meta.code.toLowerCase() === token || meta.aliases.includes(token)) {
      return meta.code;
    }
  }
  return "";
}

function normalizeCountryList(input) {
  const items = Array.isArray(input)
    ? input
    : String(input || "").split(/[\s,;]+/).filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const code = resolveCountryToken(item) || ipDb.cleanCountry(item);
    if (code && COUNTRY_META[code] && !seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  }
  return out;
}

function loadSettings() {
  const saved = readJson(UNLIMITED_FILE) || {};
  let allowed = normalizeCountryList(saved.allowedCountries);
  if (!allowed.length) allowed = [...DEFAULT_ALLOWED];
  if (process.env.SWPM_ALLOWED_COUNTRIES) {
    const envList = normalizeCountryList(process.env.SWPM_ALLOWED_COUNTRIES);
    if (envList.length) allowed = envList;
  }

  let priority = resolveCountryToken(process.env.SWPM_PRIORITY_COUNTRY || saved.priorityCountry) || DEFAULT_PRIORITY;
  if (!allowed.includes(priority)) {
    priority = allowed[0];
  }

  const thresholdRaw = process.env.SWPM_DUPLICATE_LIMIT || saved.duplicateSwitchThreshold || 3;
  const cooldownRaw = process.env.SWPM_COOLDOWN_MINUTES || saved.countryCooldownMinutes || 45;
  const maxAttemptsRaw = process.env.SWPM_MAX_ATTEMPTS || 10;
  const pollAttemptsRaw = process.env.SWPM_POLL_ATTEMPTS || 12;
  const pollIntervalRaw = process.env.SWPM_POLL_INTERVAL_MS || 1000;

  return {
    allowedCountries: allowed,
    priorityCountry: priority,
    duplicateSwitchThreshold: Math.max(1, Number(thresholdRaw) || 3),
    countryCooldownMinutes: Math.max(1, Number(cooldownRaw) || 45),
    maxAttempts: Math.max(1, Number(maxAttemptsRaw) || 10),
    pollAttempts: Math.max(1, Number(pollAttemptsRaw) || 12),
    pollIntervalMs: Math.max(1, Number(pollIntervalRaw) || 1000),
  };
}

function runCurl(args, timeoutMs = 6000) {
  try {
    const res = spawnSync("curl", args, {
      encoding: "utf8",
      env: process.env,
      timeout: timeoutMs,
    });
    if (res.error || res.status !== 0) return "";
    return String(res.stdout || "");
  } catch {
    return "";
  }
}

function fetchTrace() {
  const out = runCurl(["-4fsS", "--noproxy", "*", "--max-time", "4", TRACE_URL], 6000);
  if (out) {
    const ipMatch = out.match(/^ip=(.+)$/m);
    const locMatch = out.match(/^loc=(.+)$/m);
    const ip = ipMatch ? ipDb.cleanAddress(ipMatch[1]) : "";
    const country = locMatch ? ipDb.cleanCountry(locMatch[1]) : "";
    if (ip) return { ip, country };
  }
  const fb = runCurl(["-4fsS", "--noproxy", "*", "--max-time", "4", IPIFY_URL], 6000).trim();
  if (fb && /^[0-9a-f.:]{3,64}$/i.test(fb)) {
    return { ip: ipDb.cleanAddress(fb), country: "" };
  }
  return { ip: "", country: "" };
}

function fetchIpInfo() {
  const raw = runCurl(["-4fsS", "--noproxy", "*", "--max-time", "4", IPINFO_URL], 6000);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.ip) {
        return {
          ip: ipDb.cleanAddress(parsed.ip),
          city: String(parsed.city || "").trim(),
          country: ipDb.cleanCountry(parsed.country || ""),
          org: String(parsed.org || "").trim(),
        };
      }
    } catch {}
  }
  const trace = fetchTrace();
  return {
    ip: trace.ip,
    city: "",
    country: trace.country,
    org: "",
  };
}

function normalizeServerList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const status = String(item.status || "online").toLowerCase();
    const hostname = String(item.hostname || "").trim().toLowerCase();
    if (!hostname || status !== "online") continue;
    out.push({
      id: Number(item.id || 0),
      hostname,
      station: ipDb.cleanAddress(item.station || ""),
      load: Number(item.load || 0),
    });
  }
  out.sort((a, b) => a.load - b.load);
  return out;
}

function getCountryServers(countryCode) {
  const meta = COUNTRY_META[countryCode];
  if (!meta) return [];

  const overrideFile = process.env.SWPM_SERVERS_FILE;
  if (overrideFile && existsSync(overrideFile)) {
    const raw = readJson(overrideFile);
    if (raw && typeof raw === "object") {
      if (raw.countries && raw.countries[countryCode] && Array.isArray(raw.countries[countryCode].servers)) {
        return normalizeServerList(raw.countries[countryCode].servers);
      }
      if (Array.isArray(raw[countryCode])) {
        return normalizeServerList(raw[countryCode]);
      }
    }
    return [];
  }

  const cache = readJson(SERVERS_CACHE_FILE) || { countries: {} };
  if (!cache.countries || typeof cache.countries !== "object") cache.countries = {};
  const entry = cache.countries[countryCode];
  const now = Date.now();
  if (entry && Array.isArray(entry.servers) && entry.servers.length && (now - Number(entry.at || 0)) < SERVER_CACHE_TTL_MS) {
    return entry.servers;
  }

  const url = `https://api.nordvpn.com/v1/servers?filters[country_id]=${meta.nordId}&filters[servers_technologies][identifier]=wireguard_udp&limit=300`;
  const raw = runCurl(["-4fsS", "--noproxy", "*", "--max-time", "8", url], 10000);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      const servers = normalizeServerList(parsed);
      if (servers.length > 0) {
        cache.countries[countryCode] = { at: now, servers };
        writeJson(SERVERS_CACHE_FILE, cache);
        return servers;
      }
    } catch {}
  }

  if (entry && Array.isArray(entry.servers)) {
    return entry.servers;
  }
  return [];
}

function triggerConnect(url) {
  const customOpen = process.env.SWPM_OPEN_CMD;
  if (customOpen) {
    return spawnSync(customOpen, [url], {
      encoding: "utf8",
      env: process.env,
      timeout: 10000,
    });
  }
  return spawnSync("/usr/bin/open", ["-g", url], {
    encoding: "utf8",
    env: process.env,
    timeout: 10000,
  });
}

function formatDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec || 0)));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

function usage() {
  console.log("Usage: swpm [country|status|check [ip]|db|stats|reset-db|-h|--help]");
  console.log("Allowed countries: BE (Belgium), NL (Netherlands), DE (Germany), DK (Denmark)");
}

function cmdStatus(settings) {
  const info = fetchIpInfo();
  const trace = (!info.ip || !info.country) ? fetchTrace() : { ip: info.ip, country: info.country };
  const ip = info.ip || trace.ip || "";
  const country = info.country || trace.country || "";
  const allowed = Boolean(country && settings.allowedCountries.includes(country));
  const check = ip ? ipDb.checkIp(ip) : null;
  const stats = ipDb.getStats(settings.allowedCountries);

  const geoParts = [info.city || "?", country || "?"];
  if (info.org) geoParts.push(info.org);
  console.log(`${ip || "unknown"} (${geoParts.join(", ")})`);
  console.log(`allowed   : ${country ? (allowed ? "yes" : `NO (allowed: ${settings.allowedCountries.join(", ")})`) : "unknown"}`);
  console.log(`priority  : ${settings.priorityCountry} (order: ${ipDb.pickCountryOrder(settings.allowedCountries, settings.priorityCountry).join(" -> ")})`);
  if (check && check.block) {
    const label = check.spent ? "SPENT (429)" : (check.usedToday ? `USED TODAY (${check.status})` : "FRESH");
    console.log(`db today  : ${label} [${check.block}]${check.serverHostname ? ` server=${check.serverHostname}` : ""}`);
  }
  console.log(`ledger    : ${stats.day} total=${stats.totalIps} used=${stats.usedIps} spent=${stats.spentIps} reset_in=${formatDuration(stats.secondsToReset)}`);
  for (const row of stats.countries) {
    const cd = row.cooldownRemainingSec > 0 ? ` cooldown=${formatDuration(row.cooldownRemainingSec)}` : "";
    console.log(`  ${row.country}: used=${row.used} spent=${row.spent} servers_tried=${row.serversTried} dup_streak=${row.duplicateStreak}${cd}`);
  }
}

function cmdCheck(settings, arg) {
  let ip = ipDb.cleanAddress(arg || "");
  let trace = { ip: "", country: "" };
  if (!ip) {
    trace = fetchTrace();
    ip = trace.ip;
  }
  if (!ip || !ipDb.blockKey(ip)) {
    console.error("Could not determine a valid IP address to check.");
    process.exit(2);
  }
  const res = ipDb.checkIp(ip);
  const cc = res.country || trace.country || "?";
  const statusLabel = res.spent ? "SPENT" : (res.usedToday ? "USED_TODAY" : (res.status === "disallowed" ? "DISALLOWED" : "FRESH"));
  console.log(`${ip} [${res.block}] country=${cc} status=${statusLabel} seen=${res.seenCount} reset_in=${formatDuration(res.secondsToReset)}`);
  if (res.usedToday) {
    process.exit(1);
  }
  process.exit(0);
}

function cmdDb(settings) {
  const stats = ipDb.getStats(settings.allowedCountries);
  const rows = ipDb.listToday();
  console.log(`Daily IP DB (${stats.day} UTC, resets in ${formatDuration(stats.secondsToReset)})`);
  console.log(`File: ${stats.dbFile}`);
  console.log(`Summary: total=${stats.totalIps} used=${stats.usedIps} spent=${stats.spentIps} disallowed=${stats.disallowedIps}`);
  console.log("Countries:");
  for (const c of stats.countries) {
    const cd = c.cooldownRemainingSec > 0 ? ` cooldown=${formatDuration(c.cooldownRemainingSec)}` : "";
    console.log(`  ${c.country}: used=${c.used} spent=${c.spent} servers_tried=${c.serversTried} dup_streak=${c.duplicateStreak} fail_streak=${c.failStreak}${cd}`);
  }
  if (!rows.length) {
    console.log("No IPs recorded today.");
    return;
  }
  console.log("Today IPs:");
  for (const row of rows) {
    const srv = row.server_hostname ? ` srv=${row.server_hostname}` : "";
    console.log(`  ${String(row.block).padEnd(20)} ${String(row.status).padEnd(10)} ${String(row.country || "?").padEnd(4)} seen=${row.seen_count} ok=${row.open_count} 429=${row.refused_count}${srv}`);
  }
}

function cmdSwitch(settings, forcedArg) {
  let forcedCountry = "";
  if (forcedArg) {
    forcedCountry = resolveCountryToken(forcedArg);
    if (!forcedCountry || !settings.allowedCountries.includes(forcedCountry)) {
      console.error(`Disallowed or unknown country "${forcedArg}". Allowed countries: ${settings.allowedCountries.join(", ")}`);
      process.exit(2);
    }
  }

  const beforeTrace = fetchTrace();
  const beforeIp = beforeTrace.ip || "";
  let currentIp = beforeIp;

  if (beforeIp) {
    try {
      const beforeAllowed = !beforeTrace.country || settings.allowedCountries.includes(beforeTrace.country);
      ipDb.recordIp({ ip: beforeIp, country: beforeTrace.country, status: beforeAllowed ? "used" : "disallowed" });
    } catch {}
  }

  console.log(`Switching NordVPN (current IP: ${beforeIp || "unknown"}${beforeTrace.country ? " " + beforeTrace.country : ""})...`);

  for (let attempt = 1; attempt <= settings.maxAttempts; attempt += 1) {
    const order = ipDb.pickCountryOrder(settings.allowedCountries, settings.priorityCountry);
    const targetCountry = forcedCountry || order[0] || settings.priorityCountry;
    const meta = COUNTRY_META[targetCountry];
    if (!meta) break;

    const allServers = getCountryServers(targetCountry);
    const triedServers = ipDb.getTriedServers(targetCountry);
    const todayBlocks = ipDb.getTodayBlocks();

    const untried = allServers.filter((s) => {
      if (triedServers.has(s.hostname)) return false;
      if (s.station) {
        const sb = ipDb.blockKey(s.station);
        if (sb && todayBlocks.has(sb)) return false;
      }
      return true;
    });

    if (allServers.length > 0 && untried.length === 0) {
      ipDb.markCountryExhausted(targetCountry);
      if (forcedCountry) {
        console.error(`All known ${meta.name} (${targetCountry}) servers were already tried today.`);
        process.exit(1);
      }
      console.error(`All ${meta.name} (${targetCountry}) servers tried today, switching location...`);
      continue;
    }

    let server = null;
    let connectUrl;
    if (untried.length > 0) {
      const top = untried.slice(0, Math.min(10, untried.length));
      server = top[Math.floor(Math.random() * top.length)];
      connectUrl = `nordvpn://connect?domain=${encodeURIComponent(server.hostname)}&country=${encodeURIComponent(meta.slug)}`;
    } else {
      const countryParam = attempt % 2 === 1 ? meta.slug : meta.code.toLowerCase();
      connectUrl = `nordvpn://connect?country=${encodeURIComponent(countryParam)}`;
    }

    triggerConnect(connectUrl);

    let candidate = { ip: "", country: "" };
    for (let poll = 0; poll < settings.pollAttempts; poll += 1) {
      sleepSync(settings.pollIntervalMs);
      const probe = fetchTrace();
      if (probe.ip && probe.ip !== currentIp) {
        candidate = probe;
        break;
      }
    }

    if (!candidate.ip || candidate.ip === currentIp) {
      if (server) {
        ipDb.recordServer({
          hostname: server.hostname,
          serverId: server.id,
          country: targetCountry,
          stationIp: server.station,
          status: "failed",
        });
      }
      const failRes = ipDb.noteCountryFailure(targetCountry, {
        threshold: settings.duplicateSwitchThreshold,
        cooldownMinutes: settings.countryCooldownMinutes,
      });
      console.error(`IP unchanged on ${targetCountry}${server ? ` (${server.hostname})` : ""}, retrying...`);
      if (failRes.switchedCooldown && !forcedCountry) {
        console.error(`Too many failures in ${targetCountry}, switching location...`);
      }
      continue;
    }

    currentIp = candidate.ip;
    let detectedCountry = candidate.country;
    let info = { ip: "", city: "", country: "", org: "" };
    if (!detectedCountry) {
      info = fetchIpInfo();
      if (info.ip === candidate.ip && info.country) {
        detectedCountry = info.country;
      }
    }

    if (detectedCountry && !settings.allowedCountries.includes(detectedCountry)) {
      ipDb.recordIp({
        ip: candidate.ip,
        status: "disallowed",
        country: detectedCountry,
        serverHostname: server ? server.hostname : "",
        serverId: server ? server.id : 0,
      });
      if (server) {
        ipDb.recordServer({
          hostname: server.hostname,
          serverId: server.id,
          country: targetCountry,
          stationIp: server.station,
          egressIp: candidate.ip,
          status: "failed",
        });
      }
      const failRes = ipDb.noteCountryFailure(targetCountry, {
        threshold: settings.duplicateSwitchThreshold,
        cooldownMinutes: settings.countryCooldownMinutes,
      });
      console.error(`Disallowed country ${detectedCountry} (${candidate.ip}), allowed: ${settings.allowedCountries.join(",")}; retrying...`);
      if (failRes.switchedCooldown && !forcedCountry) {
        console.error(`Switching away from ${targetCountry}...`);
      }
      continue;
    }

    const check = ipDb.checkIp(candidate.ip);
    if (check.usedToday) {
      const shownCountry = detectedCountry || targetCountry;
      if (server) {
        ipDb.recordServer({
          hostname: server.hostname,
          serverId: server.id,
          country: targetCountry,
          stationIp: server.station,
          egressIp: candidate.ip,
          status: "duplicate",
        });
      }
      const dup = ipDb.noteCountryDuplicate(targetCountry, {
        threshold: settings.duplicateSwitchThreshold,
        cooldownMinutes: settings.countryCooldownMinutes,
      });
      console.error(`Already used today: ${candidate.ip} (${shownCountry}) [streak ${dup.streak}/${settings.duplicateSwitchThreshold} in ${targetCountry}]`);
      if (dup.switchedCooldown && !forcedCountry) {
        console.error(`Too many repeat IPs in ${targetCountry}, switching location...`);
      }
      continue;
    }

    if (!info.ip) {
      info = fetchIpInfo();
    }
    const finalCountry = detectedCountry || (info.ip === candidate.ip ? info.country : "") || targetCountry;
    if (finalCountry && !settings.allowedCountries.includes(finalCountry)) {
      ipDb.recordIp({ ip: candidate.ip, status: "disallowed", country: finalCountry });
      console.error(`Disallowed country ${finalCountry} (${candidate.ip}), retrying...`);
      continue;
    }

    const matchedServer = server && (!finalCountry || finalCountry === targetCountry) ? server : null;
    ipDb.noteCountrySuccess(finalCountry);
    ipDb.recordIp({
      ip: candidate.ip,
      status: "used",
      country: finalCountry,
      city: info.ip === candidate.ip ? info.city : "",
      org: info.ip === candidate.ip ? info.org : "",
      serverHostname: matchedServer ? matchedServer.hostname : "",
      serverId: matchedServer ? matchedServer.id : 0,
    });
    if (matchedServer) {
      ipDb.recordServer({
        hostname: matchedServer.hostname,
        serverId: matchedServer.id,
        country: targetCountry,
        stationIp: matchedServer.station,
        egressIp: candidate.ip,
        status: "used",
      });
    }

    const geoParts = [info.ip === candidate.ip && info.city ? info.city : "?", finalCountry || "?"];
    if (info.ip === candidate.ip && info.org) geoParts.push(info.org);
    const serverTag = matchedServer ? ` [server: ${matchedServer.hostname}]` : "";
    console.log(`IP: ${beforeIp || "unknown"} -> ${candidate.ip} (${geoParts.join(", ")})${serverTag}`);
    process.exit(0);
  }

  console.error(`Could not obtain a fresh allowed IP after ${settings.maxAttempts} attempts (last IP: ${currentIp || "unknown"}).`);
  process.exit(1);
}

function main() {
  const args = process.argv.slice(2);
  const sub = String(args[0] || "").trim();
  const subLower = sub.toLowerCase();
  const settings = loadSettings();

  if (subLower === "-h" || subLower === "--help" || subLower === "help") {
    usage();
    return;
  }
  if (subLower === "status") {
    if (args.length > 1) {
      usage();
      process.exit(2);
    }
    cmdStatus(settings);
    return;
  }
  if (subLower === "check") {
    cmdCheck(settings, args[1] || "");
    return;
  }
  if (subLower === "db" || subLower === "stats") {
    cmdDb(settings);
    return;
  }
  if (subLower === "reset-db") {
    const res = ipDb.clearToday();
    console.log(`Cleared daily IP database for ${res.day} (${res.dbFile})`);
    return;
  }
  if (!sub || subLower === "switch") {
    cmdSwitch(settings, args[1] || "");
    return;
  }
  if (args.length === 1) {
    cmdSwitch(settings, sub);
    return;
  }
  usage();
  process.exit(2);
}

if (require.main === module) main();

module.exports = {
  COUNTRY_META,
  DEFAULT_ALLOWED,
  DEFAULT_PRIORITY,
  resolveCountryToken,
  normalizeCountryList,
  loadSettings,
  getCountryServers,
};
