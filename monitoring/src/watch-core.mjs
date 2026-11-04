// External ALARM-ONLY watcher (plan 7a, 4 Nov 2026): pure logic, no I/O, so every rule is tested with plain values.
// It holds no keys, never signs and never pauses; it only tells a human that
//  - coverage: the X1 synthetic supply is not backed by the Ethereum lockbox,
//  - pending: a bridge message waits too long in either direction,
//  - heartbeat: the main monitor (the one that can pause) stopped reporting to Healthchecks.io,
//  - balance (optional): a relayer wallet runs low,
//  - unknown: a check could not be completed for too long (its sources failed or disagree).
// Units: lockbox VMPX has 18 decimals, the X1 synthetic 9, so circulating = supply9 * 1e9 (same as invariant.mjs).

export const SEV = { OK: 0, WARN: 1, CRITICAL: 2 };
export const SEV_NAME = ["OK", "WARN", "CRITICAL"];
export const SCALE = 10n ** 9n;

export const DEFAULTS = {
  coverageStreak: 3,        // consecutive cycles with a shortfall in every source before CRITICAL
  pendingWarnSec: 900,      // a message older than this is WARN
  pendingCritSec: 3600,     // a message older than this is CRITICAL
  pendingCritCount: 5,      // more than this many messages older than pendingWarnSec at once is CRITICAL
  unknownSec: 600,          // a check without a complete result for longer is WARN
  repeatSec: 1800,          // an active alarm is repeated at most this often
  maxPerWindow: 10,         // messages per window (CRITICAL ones are never held back)
  windowSec: 600,
  outboxMax: 50,
};

export const fmtDur = (s) => (s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : s >= 60 ? `${Math.round(s / 60)} min` : `${Math.round(s)} s`);
export const fmtUnits = (v, dec) => {
  const neg = v < 0n; if (neg) v = -v;
  const d = 10n ** BigInt(dec), i = v / d, f = (v % d).toString().padStart(dec, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${i.toLocaleString("pl-PL").replace(/ /g, " ")}${f ? "," + f.slice(0, 4) : ""}`;
};
const uniq = (xs) => [...new Set(xs.map(String))];

/**
 * Coverage. lockedBySource / supply9BySource: arrays of BigInt (one value per source that answered; failed sources are
 * left out). The X1 supply must be read BEFORE the Ethereum balance (latest), so a lock is always visible by the time
 * its mint is: a genuine shortfall is then a mint without lock (or an unlock without burn).
 * Returns { cond, streak } where streak is the new count of consecutive shortfall cycles.
 */
export function coverage({ lockedBySource, supply9BySource, streak = 0, cfg = DEFAULTS }) {
  if (!lockedBySource.length || !supply9BySource.length) return { cond: null, streak };
  const diverged = uniq(lockedBySource).length > 1 || uniq(supply9BySource).length > 1;
  const short = lockedBySource.every((l) => supply9BySource.every((s) => l < s * SCALE));
  const locked = lockedBySource.reduce((a, b) => (b < a ? b : a)), circ = supply9BySource.reduce((a, b) => (b > a ? b : a)) * SCALE;
  const values = `lockbox ${fmtUnits(locked, 18)} VMPX, podaż X1 ${fmtUnits(circ, 18)}`;
  if (short) {
    const n = streak + 1;
    const sev = n >= cfg.coverageStreak ? SEV.CRITICAL : SEV.WARN;
    return { streak: n, cond: { key: "coverage", sev, text: `POKRYCIE: podaż na X1 większa niż lockbox o ${fmtUnits(circ - locked, 18)} VMPX (${values}; ${n}. odczyt z rzędu)` } };
  }
  if (diverged) return { streak: 0, cond: { key: "coverage", sev: SEV.WARN, text: `POKRYCIE: źródła RPC podają różne wartości (${values}); bez wniosku` } };
  return { streak: 0, cond: { key: "coverage", sev: SEV.OK, text: `pokrycie OK (${values})` } };
}

/** Pending messages: items [{id, dir: "e2x"|"x2e", at}] that are not delivered yet; at = dispatch time (s). */
export function pending({ items, now, cfg = DEFAULTS }) {
  const aged = items.map((m) => ({ ...m, age: now - m.at })).filter((m) => m.age > cfg.pendingWarnSec).sort((a, b) => b.age - a.age);
  if (!aged.length) return { key: "pending", sev: SEV.OK, text: `brak zaległych wiadomości (w drodze: ${items.length})` };
  const oldest = aged[0];
  const sev = oldest.age > cfg.pendingCritSec || aged.length > cfg.pendingCritCount ? SEV.CRITICAL : SEV.WARN;
  const by = (d) => aged.filter((m) => m.dir === d).length;
  const list = aged.slice(0, 5).map((m) => `${m.dir === "e2x" ? "ETH→X1" : "X1→ETH"} ${m.id.slice(0, 10)}… ${fmtDur(m.age)}`).join("; ");
  return { key: "pending", sev, text: `ZALEGŁE WIADOMOŚCI: ${aged.length} czeka ponad ${fmtDur(cfg.pendingWarnSec)} (ETH→X1 ${by("e2x")}, X1→ETH ${by("x2e")}), najstarsza ${fmtDur(oldest.age)}. ${list}` };
}

/** Healthchecks.io status of the main monitor's check: "up" | "new" | "started" | "grace" | "down" | "paused". */
export function heartbeat({ status, lastPing }) {
  const ago = lastPing ? ` (ostatni ping: ${lastPing})` : "";
  if (status === "up" || status === "started") return { key: "heartbeat", sev: SEV.OK, text: `główny monitor żyje${ago}` };
  if (status === "down" || status === "grace") return { key: "heartbeat", sev: SEV.CRITICAL, text: `GŁÓWNY MONITOR nie raportuje: Healthchecks „${status}”${ago}. Auto-pauza może nie działać.` };
  if (status === "new") return { key: "heartbeat", sev: SEV.WARN, text: "GŁÓWNY MONITOR: check w Healthchecks nie dostał jeszcze żadnego pingu" };
  return { key: "heartbeat", sev: SEV.WARN, text: `GŁÓWNY MONITOR: nieoczekiwany stan checku w Healthchecks „${status}”${ago}` };
}

/** Balance of a watched wallet: value and min in whole units (XNT / ETH) as Number. */
export function balance({ label, unit, value, min }) {
  const v = value.toLocaleString("pl-PL", { maximumFractionDigits: 4 });
  if (value < min) return { key: `balance:${label}`, sev: SEV.WARN, text: `NISKIE SALDO ${label}: ${v} ${unit} (próg ${min} ${unit})` };
  return { key: `balance:${label}`, sev: SEV.OK, text: `saldo ${label} OK: ${v} ${unit}` };
}

/** A check that has had no complete result for too long. lastOk = time of its last complete result (or start). */
export function unknown({ check, lastOk, now, why, cfg = DEFAULTS }) {
  const age = now - lastOk;
  if (age <= cfg.unknownSec) return null;
  return { key: `unknown:${check}`, sev: SEV.WARN, text: `NIE MOGĘ SPRAWDZIĆ: ${check} od ${fmtDur(age)} (${why || "błąd źródeł"})` };
}

export function newState() { return { v: 1, active: {}, outbox: [], sent: [], coverageStreak: 0, lastOk: {}, ethCursor: null, e2x: {}, x2e: {}, delivered: {}, x1Dispatch: {} }; }

/**
 * One alerting step. conds: conditions evaluated in this cycle ({key, sev, text}); a key that is evaluated as OK while
 * active is cleared with a "back to normal" message; an active key that was NOT evaluated stays as it is (its check
 * failed; the unknown:<check> condition covers that). Messages go to st.outbox (sent and removed by the caller).
 */
export function step(st, { conds, now, label, cfg = DEFAULTS }) {
  const pre = label ? `[${label}] ` : "";
  const push = (sev, text) => { st.outbox.push({ sev, text: pre + text, at: now }); };
  const seen = new Set();
  for (const c of conds.filter(Boolean)) {
    seen.add(c.key);
    const a = st.active[c.key];
    if (c.sev === SEV.OK) {
      if (a) { push(SEV.OK, `✅ wróciło do normy po ${fmtDur(now - a.since)}: ${c.text}`); delete st.active[c.key]; }
      continue;
    }
    const icon = c.sev === SEV.CRITICAL ? "🔴" : "🟠";
    if (!a) { st.active[c.key] = { sev: c.sev, since: now, lastSent: now }; push(c.sev, `${icon} ${SEV_NAME[c.sev]}: ${c.text}`); }
    else if (c.sev > a.sev) { a.sev = c.sev; a.lastSent = now; push(c.sev, `${icon} ${SEV_NAME[c.sev]} (eskalacja): ${c.text}`); }
    else if (now - a.lastSent >= cfg.repeatSec) { a.lastSent = now; push(a.sev, `${icon} nadal ${SEV_NAME[a.sev]} od ${fmtDur(now - a.since)}: ${c.text}`); }
  }
  // an unknown:<check> condition that was not raised this cycle has recovered
  for (const k of Object.keys(st.active)) if (k.startsWith("unknown:") && !seen.has(k)) {
    push(SEV.OK, `✅ ${k.slice(8)} znowu sprawdzane (przerwa ${fmtDur(now - st.active[k].since)})`); delete st.active[k];
  }
  if (st.outbox.length > cfg.outboxMax) st.outbox.splice(0, st.outbox.length - cfg.outboxMax);
  return st;
}

/** The next message that may be sent now (rate limit; CRITICAL is never held back), or null. */
export function nextToSend(st, now, cfg = DEFAULTS) {
  if (!st.outbox.length) return null;
  st.sent = st.sent.filter((t) => now - t < cfg.windowSec);
  const crit = st.outbox.findIndex((m) => m.sev === SEV.CRITICAL);
  if (crit >= 0) return crit;
  return st.sent.length < cfg.maxPerWindow ? 0 : null;
}
export function markSent(st, idx, now) { st.outbox.splice(idx, 1); st.sent.push(now); }

/** Overall result for the Healthchecks ping of this watcher: "fail" while any CRITICAL is active (second channel). */
export function pingKind(st) { return Object.values(st.active).some((a) => a.sev === SEV.CRITICAL) ? "fail" : "ok"; }

export function summary(st) {
  const act = Object.entries(st.active).map(([k, a]) => `${k}=${SEV_NAME[a.sev]}`);
  return act.length ? `aktywne: ${act.join(", ")}` : "wszystko OK";
}

// ---- parsing helpers (Ethereum ABI / X1 account layout) ----

/** ABI-encoded `bytes` (Dispatch log data) -> Buffer */
export function abiBytes(hexData) {
  const b = Buffer.from(hexData.replace(/^0x/, ""), "hex");
  const off = Number(BigInt("0x" + b.subarray(0, 32).toString("hex")));
  const len = Number(BigInt("0x" + b.subarray(off, off + 32).toString("hex")));
  return b.subarray(off + 32, off + 32 + len);
}
/** X1 mailbox DISPATCH account: 1 init | 8 disc | 4 nonce | 8 slot | 32 unique pubkey | message -> slot (u64 LE) */
export function dispatchSlot(data) { return data.length >= 21 ? Number(data.readBigUInt64LE(13)) : null; }
export const pad32 = (addr) => "0x" + addr.toLowerCase().replace(/^0x/, "").padStart(64, "0");
