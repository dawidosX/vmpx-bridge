#!/usr/bin/env node
// External ALARM-ONLY watcher (plan 7a). Read-only: no keys, no transactions, no listening port. Rules: watch-core.mjs.
//   node watch.mjs             loop (systemd service)
//   node watch.mjs --once      one cycle, then exit
//   node watch.mjs --dry-run   with --once: print what would be sent; no Telegram, no Healthchecks ping, no credentials
//   node watch.mjs --test      one test message to Telegram + one Healthchecks ping, then exit
// env (no secrets here):
//   ETH_RPCS, X1_RPCS        comma-separated, 1-2 INDEPENDENT public providers each (not the bridge's own nodes)
//   LOCKBOX, TOKEN, ETH_MAILBOX, ETH_DOMAIN, X1_MAILBOX, X1_PROGRAM, X1_MINT, X1_DOMAIN
//   LOOKBACK_BLOCKS (7200: first Ethereum scan), POLL_SEC (60), PENDING_EVERY_SEC (120), LABEL ("most")
//   BALANCE_WATCH "label|eth|0xaddr|min,label|x1|base58|min" (optional), HC_MAIN_CHECK (uuid of the main monitor's
//   check; optional), HC_API (https://healthchecks.io), TELEGRAM_API (https://api.telegram.org), RPC_TIMEOUT_S (15)
//   STATE_FILE (default $STATE_DIRECTORY/state.json)
//   PENDING_WARN_S, PENDING_CRIT_S, PENDING_CRIT_COUNT, COVERAGE_STREAK, UNKNOWN_S, REPEAT_S (watch-core DEFAULTS)
// credentials ($CREDENTIALS_DIRECTORY, systemd LoadCredential=; never in argv, env or logs):
//   telegram      TELEGRAM_BOT_TOKEN=..., TELEGRAM_CHAT_ID=...
//   healthchecks  HC_PING_URL=https://hc-ping.com/<uuid>, HC_API_KEY=<read-only API key> (the key only if HC_MAIN_CHECK)
import { readFileSync, writeFileSync, renameSync, openSync, fsyncSync, closeSync } from "node:fs";
import { keccak256, parseMessage, mailboxAccount, T } from "./evidence.mjs";
import { processedMessagePda, b58dec, b58enc } from "./pda.mjs";
import { checkTelegramApi, checkToken, checkChat, redact, errorCode } from "./alerts-core.mjs";
import { DEFAULTS, SEV, coverage, pending, heartbeat, balance, unknown, newState, step, nextToSend, markSent, pingKind, summary,
  abiBytes, dispatchSlot, pad32 } from "./watch-core.mjs";

const env = process.env, argv = process.argv.slice(2);
const ONCE = argv.includes("--once"), DRY = argv.includes("--dry-run"), TEST = argv.includes("--test");
const secrets = [];
const log = (...a) => console.log(redact([new Date().toISOString(), ...a].join(" "), secrets));
const fail = (m) => { log(`refusing to start: ${m}`); process.exit(2); };
const nowSec = () => Math.floor(Date.now() / 1000);

const list = (v) => (v || "").split(",").map((s) => s.trim()).filter(Boolean);
const ETH_RPCS = list(env.ETH_RPCS), X1_RPCS = list(env.X1_RPCS);
if (!TEST) {
  for (const k of ["LOCKBOX", "TOKEN", "ETH_MAILBOX", "ETH_DOMAIN", "X1_MAILBOX", "X1_PROGRAM", "X1_MINT", "X1_DOMAIN"]) if (!env[k]) fail(`missing env ${k}`);
  if (!ETH_RPCS.length || !X1_RPCS.length) fail("ETH_RPCS and X1_RPCS need at least one URL each");
  for (const u of [...ETH_RPCS, ...X1_RPCS]) if (!/^https:\/\//.test(u)) fail("RPC URLs must be https (public providers)");
}
const cfg = { ...DEFAULTS };
for (const [k, e] of [["pendingWarnSec", "PENDING_WARN_S"], ["pendingCritSec", "PENDING_CRIT_S"], ["pendingCritCount", "PENDING_CRIT_COUNT"],
  ["coverageStreak", "COVERAGE_STREAK"], ["unknownSec", "UNKNOWN_S"], ["repeatSec", "REPEAT_S"]]) if (env[e]) cfg[k] = Number(env[e]);
const LABEL = env.LABEL ?? "most";
const POLL = Number(env.POLL_SEC || 60) * 1000, PENDING_EVERY = Number(env.PENDING_EVERY_SEC || 120);
const LOOKBACK = Number(env.LOOKBACK_BLOCKS || 7200), TIMEOUT = Number(env.RPC_TIMEOUT_S || 15) * 1000;
const STATE_FILE = env.STATE_FILE || (env.STATE_DIRECTORY ? `${env.STATE_DIRECTORY.split(":")[0]}/state.json` : "");
const HC_API = env.HC_API || "https://healthchecks.io";
const tgApi = checkTelegramApi(env.TELEGRAM_API || "https://api.telegram.org");
if (!tgApi.ok) fail(`TELEGRAM_API ${tgApi.why}`);
const TG_API = (env.TELEGRAM_API || "https://api.telegram.org").replace(/\/+$/, "");

function cred(name, keys, required) {
  if (!env.CREDENTIALS_DIRECTORY) { if (required) fail(`no credential '${name}' (systemd LoadCredential)`); return null; }
  let text; try { text = readFileSync(`${env.CREDENTIALS_DIRECTORY}/${name}`, "utf8"); } catch (e) { if (required) fail(`cannot read credential '${name}' (${errorCode(e)})`); return null; }
  const kv = Object.fromEntries(text.split("\n").map((l) => l.match(/^([A-Z_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim()]));
  for (const k of keys) if (kv[k]) secrets.push(kv[k]);
  return kv;
}
let tg = null, hc = null;
if (!DRY) {
  tg = cred("telegram", ["TELEGRAM_BOT_TOKEN"], true);
  if (tg.TELEGRAM_BOT_TOKEN) secrets.push(tg.TELEGRAM_BOT_TOKEN.split(":").slice(1).join(":"));
  if (!checkToken(tg.TELEGRAM_BOT_TOKEN || "") || !checkChat(tg.TELEGRAM_CHAT_ID || "")) fail("incomplete or invalid Telegram credential");
  hc = cred("healthchecks", ["HC_PING_URL", "HC_API_KEY"], true);
  if (!/^https:\/\/hc-ping\.com\/[0-9a-f-]{36}$/.test(hc.HC_PING_URL || "")) fail("HC_PING_URL must be https://hc-ping.com/<uuid>");
  if (hc.HC_PING_URL) secrets.push(hc.HC_PING_URL.split("/").pop());
  if (env.HC_MAIN_CHECK && !hc.HC_API_KEY) fail("HC_MAIN_CHECK set but HC_API_KEY missing in the healthchecks credential");
}

// ---- I/O ----
async function http(url, opts = {}) {
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(TIMEOUT), headers: { "user-agent": "vmpx-watch", ...(opts.headers || {}) } });
  const text = await r.text();
  if (!r.ok) throw new Error(`${new URL(url).host} HTTP ${r.status}`);
  return text;
}
async function jrpc(url, method, params) {
  const j = JSON.parse(await http(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }));
  if (j.error) throw new Error(`${new URL(url).host} ${method}: ${JSON.stringify(j.error).slice(0, 120)}`);
  return j.result;
}
const settled = async (urls, f) => (await Promise.allSettled(urls.map(f))).map((r, i) => (r.status === "fulfilled" ? r.value : (log(`source ${new URL(urls[i]).host}: ${r.reason?.message}`), null)));
const hex = (n) => "0x" + n.toString(16);
async function pool(items, n, f) { const out = []; let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await f(items[k]); } })); return out; }

const SEL_BALANCE_OF = "0x70a08231", SEL_DELIVERED = keccak256(Buffer.from("delivered(bytes32)")).slice(0, 10);
const programHex = "0x" + b58dec(env.X1_PROGRAM || "11111111111111111111111111111111").toString("hex").padStart(64, "0");

async function readCoverage(st) {
  const supply = await settled(X1_RPCS, (u) => jrpc(u, "getTokenSupply", [env.X1_MINT, { commitment: "finalized" }]).then((r) => BigInt(r.value.amount)));
  const locked = await settled(ETH_RPCS, (u) => jrpc(u, "eth_call", [{ to: env.TOKEN, data: SEL_BALANCE_OF + pad32(env.LOCKBOX).slice(2) }, "latest"]).then(BigInt));
  const s = supply.filter((x) => x !== null), l = locked.filter((x) => x !== null);
  if (!s.length || !l.length) throw new Error("no coverage source answered");
  const r = coverage({ lockedBySource: l, supply9BySource: s, streak: st.coverageStreak, cfg });
  st.coverageStreak = r.streak;
  return r.cond;
}

async function x1BlockTime(slot) {
  try { const t = await jrpc(X1_RPCS[0], "getBlockTime", [slot]); if (t) return t; } catch { /* pruned: estimate below */ }
  const cur = await jrpc(X1_RPCS[0], "getSlot", [{ commitment: "finalized" }]);
  return nowSec() - Math.round((cur - slot) * 0.4);
}

async function readPending(st) {
  const E = ETH_RPCS[0], X = X1_RPCS[0];
  // ETH -> X1: Dispatch logs of the lockbox (incremental, 256-block overlap); delivered when the processed PDA exists
  const latest = parseInt(await jrpc(E, "eth_blockNumber", []), 16);
  const from = st.ethCursor === null ? Math.max(0, latest - LOOKBACK) : Math.max(0, st.ethCursor - 256);
  const times = {};
  for (let f = from; f <= latest; f += 5000) {
    const logs = await jrpc(E, "eth_getLogs", [{ address: env.ETH_MAILBOX, topics: [T.DISPATCH, pad32(env.LOCKBOX)], fromBlock: hex(f), toBlock: hex(Math.min(f + 4999, latest)) }]);
    for (const l of logs) {
      const m = parseMessage(abiBytes(l.data));
      if (m.destination !== Number(env.X1_DOMAIN) || st.delivered[m.id] || st.e2x[m.id]) continue;
      const b = parseInt(l.blockNumber, 16);
      times[b] ??= parseInt((await jrpc(E, "eth_getBlockByNumber", [hex(b), false])).timestamp, 16);
      st.e2x[m.id] = times[b];
    }
  }
  st.ethCursor = latest;
  const e2xIds = Object.keys(st.e2x);
  for (let i = 0; i < e2xIds.length; i += 100) {
    const chunk = e2xIds.slice(i, i + 100);
    const pdas = chunk.map((id) => processedMessagePda(id, env.X1_MAILBOX));
    const r = await jrpc(X, "getMultipleAccounts", [pdas, { commitment: "confirmed", encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
    r.value.forEach((a, k) => { if (a) { st.delivered[chunk[k]] = 1; delete st.e2x[chunk[k]]; } });
  }
  // X1 -> ETH: DISPATCH accounts of our token program in the X1 mailbox; delivered when Mailbox.delivered(id) is true
  const accs = await jrpc(X, "getProgramAccounts", [env.X1_MAILBOX, { commitment: "finalized", encoding: "base64",
    filters: [{ memcmp: { offset: 1, bytes: b58enc(Buffer.from("DISPATCH")) } }] }]);
  for (const a of accs) {
    if (st.x1Dispatch[a.pubkey]) continue;
    const d = Buffer.from(a.account.data[0], "base64"), k = mailboxAccount(d);
    if (!k || k.kind !== "dispatch") continue;
    const m = parseMessage(k.message);
    const ours = m.sender === programHex && m.destination === Number(env.ETH_DOMAIN);
    st.x1Dispatch[a.pubkey] = ours ? m.id : 0;
    if (ours && !st.delivered[m.id]) st.x2e[m.id] = { slot: dispatchSlot(d), at: null };
  }
  await pool(Object.keys(st.x2e), 6, async (id) => {
    const r = await jrpc(E, "eth_call", [{ to: env.ETH_MAILBOX, data: SEL_DELIVERED + id.slice(2) }, "latest"]);
    if (BigInt(r) === 1n) { st.delivered[id] = 1; delete st.x2e[id]; return; }
    st.x2e[id].at ??= await x1BlockTime(st.x2e[id].slot);
  });
  const ours = Object.values(st.x1Dispatch).filter(Boolean).length;
  if (DRY || !st.pendingLogged) { log(`pending: Ethereum blocks ${from}-${latest}, X1 DISPATCH accounts ${accs.length} (ours ${ours}), delivered known ${Object.keys(st.delivered).length}`); st.pendingLogged = 1; }
  const items = [...Object.entries(st.e2x).map(([id, at]) => ({ id, dir: "e2x", at })), ...Object.entries(st.x2e).map(([id, v]) => ({ id, dir: "x2e", at: v.at }))];
  return pending({ items, now: nowSec(), cfg });
}

async function readHeartbeat() {
  const j = JSON.parse(await http(`${HC_API}/api/v3/checks/${env.HC_MAIN_CHECK}`, { headers: { "X-Api-Key": hc.HC_API_KEY } }));
  return heartbeat({ status: j.status, lastPing: j.last_ping });
}

const WATCH = list(env.BALANCE_WATCH).map((s) => { const [label, chain, addr, min] = s.split("|"); return { label, chain, addr, min: Number(min) }; });
async function readBalances() {
  return Promise.all(WATCH.map(async (w) => {
    const value = w.chain === "eth" ? Number(BigInt(await jrpc(ETH_RPCS[0], "eth_getBalance", [w.addr, "latest"]))) / 1e18
      : (await jrpc(X1_RPCS[0], "getBalance", [w.addr, { commitment: "confirmed" }])).value / 1e9;
    return balance({ label: w.label, unit: w.chain === "eth" ? "ETH" : "XNT", value, min: w.min });
  }));
}

async function sendTelegram(text) {
  const body = new URLSearchParams({ chat_id: tg.TELEGRAM_CHAT_ID, text, disable_web_page_preview: "true" });
  const j = JSON.parse(await http(`${TG_API}/bot${tg.TELEGRAM_BOT_TOKEN}/sendMessage`, { method: "POST", body }));
  if (!j.ok) throw new Error(`telegram: ${j.description || "not ok"}`);
}
async function pingHc(kind, text) { await http(hc.HC_PING_URL + (kind === "fail" ? "/fail" : ""), { method: "POST", body: text.slice(0, 2000) }); }

function loadState() {
  if (!STATE_FILE) return newState();
  try { return { ...newState(), ...JSON.parse(readFileSync(STATE_FILE, "utf8")) }; } catch (e) { log(`state: ${errorCode(e)}, starting fresh`); return newState(); }
}
function saveState(st) {
  if (!STATE_FILE || DRY) return;
  const tmp = `${STATE_FILE}.tmp`; writeFileSync(tmp, JSON.stringify(st)); const fd = openSync(tmp, "r"); fsyncSync(fd); closeSync(fd); renameSync(tmp, STATE_FILE);
}

// ---- cycle ----
const CHECKS = [["coverage", 0, readCoverage], ["pending", PENDING_EVERY, readPending], ...(env.HC_MAIN_CHECK ? [["heartbeat", 0, readHeartbeat]] : []), ...(WATCH.length ? [["balance", 300, readBalances]] : [])];
const lastRun = {};
async function cycle(st) {
  const now = nowSec(), conds = [], errs = {};
  for (const [name, every, f] of CHECKS) {
    st.lastOk[name] ??= now;
    if (every && lastRun[name] && now - lastRun[name] < every) continue;
    lastRun[name] = now;
    try { const c = await f(st); conds.push(...[].concat(c)); st.lastOk[name] = nowSec(); }
    catch (e) { errs[name] = e.message; log(`${name}: ${e.message}`); }
    conds.push(unknown({ check: name, lastOk: st.lastOk[name], now: nowSec(), why: errs[name], cfg }));
  }
  if (DRY) for (const c of conds.filter(Boolean)) log(`[dry-run] ${c.key}: ${["OK", "WARN", "CRITICAL"][c.sev]} ${c.text}`);
  step(st, { conds, now: nowSec(), label: LABEL, cfg });
  let idx;
  while ((idx = nextToSend(st, nowSec(), cfg)) !== null) {
    const m = st.outbox[idx];
    if (DRY) { log(`[dry-run] would send: ${m.text}`); markSent(st, idx, nowSec()); continue; }
    try { await sendTelegram(m.text); markSent(st, idx, nowSec()); } catch (e) { log(`telegram: ${e.message} (kept in outbox: ${st.outbox.length})`); break; }
  }
  const kind = pingKind(st), text = `${summary(st)}; outbox ${st.outbox.length}`;
  if (DRY) log(`[dry-run] healthchecks ping (${kind}): ${text}`);
  else try { await pingHc(kind, text); } catch (e) { log(`healthchecks ping: ${e.message}`); }
  saveState(st);
  log(`cycle done: ${text}${Object.keys(errs).length ? `; errors: ${Object.keys(errs).join(",")}` : ""}`);
}

if (TEST) {
  const host = (() => { try { return readFileSync("/etc/hostname", "utf8").trim(); } catch { return "?"; } })();
  await sendTelegram(`[${LABEL}] Wiadomość testowa zewnętrznego monitora TYLKO-ALARM z ${host}, ${new Date().toISOString().slice(0, 19).replace("T", " ")} UTC. Jeśli ją widzisz, kanał działa.`);
  await pingHc("ok", "test");
  log("test: Telegram message sent, Healthchecks pinged");
  process.exit(0);
}
const st = loadState();
log(`start: label "${LABEL}", ETH sources ${ETH_RPCS.length}, X1 sources ${X1_RPCS.length}, checks ${CHECKS.map((c) => c[0]).join(",")}${DRY ? " (dry run)" : ""}`);
if (X1_RPCS.length < 2 || ETH_RPCS.length < 2) log("note: fewer than 2 sources on a chain: coverage shortfall is judged on one source");
do {
  await cycle(st);
  if (ONCE) break;
  await new Promise((r) => setTimeout(r, POLL));
} while (true);
