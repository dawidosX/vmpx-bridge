import { test } from "node:test";
import assert from "node:assert/strict";
import { SEV, SCALE, DEFAULTS, coverage, pending, heartbeat, balance, unknown, newState, step, nextToSend, markSent, pingKind,
  abiBytes, dispatchSlot, pad32, fmtUnits } from "../src/watch-core.mjs";

const E18 = 10n ** 18n;

test("coverage OK when lockbox >= supply, surplus is not an alarm", () => {
  const r = coverage({ lockedBySource: [100n * E18 + 5n], supply9BySource: [100n * 10n ** 9n] });
  assert.equal(r.cond.sev, SEV.OK); assert.equal(r.streak, 0);
});

test("coverage shortfall: WARN until the streak, then CRITICAL; a good read resets the streak", () => {
  const short = { lockedBySource: [99n * E18], supply9BySource: [100n * 10n ** 9n] };
  let r = coverage({ ...short, streak: 0 }); assert.equal(r.cond.sev, SEV.WARN); assert.equal(r.streak, 1);
  r = coverage({ ...short, streak: r.streak }); assert.equal(r.cond.sev, SEV.WARN);
  r = coverage({ ...short, streak: r.streak }); assert.equal(r.cond.sev, SEV.CRITICAL); assert.equal(r.streak, 3);
  assert.match(r.cond.text, /o 1 VMPX/);
  r = coverage({ lockedBySource: [100n * E18], supply9BySource: [100n * 10n ** 9n], streak: r.streak });
  assert.equal(r.cond.sev, SEV.OK); assert.equal(r.streak, 0);
});

test("coverage: a shortfall must show in EVERY source; disagreeing sources are only WARN", () => {
  const r = coverage({ lockedBySource: [99n * E18, 101n * E18], supply9BySource: [100n * 10n ** 9n], streak: 5 });
  assert.equal(r.cond.sev, SEV.WARN); assert.equal(r.streak, 0); assert.match(r.cond.text, /różne wartości/);
});

test("coverage: one wei below supply is a shortfall (no tolerance needed: 9-dec supply scales exactly)", () => {
  const r = coverage({ lockedBySource: [100n * 10n ** 9n * SCALE - 1n], supply9BySource: [100n * 10n ** 9n], streak: 2 });
  assert.equal(r.cond.sev, SEV.CRITICAL);
});

test("coverage: no source answered -> no condition (unknown handles it)", () => {
  assert.equal(coverage({ lockedBySource: [], supply9BySource: [1n] }).cond, null);
});

test("pending thresholds: fresh OK, > 15 min WARN, > 60 min CRITICAL, > 5 old at once CRITICAL", () => {
  const now = 100000;
  const m = (age, dir = "e2x", i = 0) => ({ id: "0x" + String(i).padStart(64, "a"), dir, at: now - age });
  assert.equal(pending({ items: [m(60)], now }).sev, SEV.OK);
  assert.equal(pending({ items: [m(901)], now }).sev, SEV.WARN);
  assert.equal(pending({ items: [m(3601, "x2e")], now }).sev, SEV.CRITICAL);
  const six = [1, 2, 3, 4, 5, 6].map((i) => m(1000, i % 2 ? "e2x" : "x2e", i));
  const r = pending({ items: six, now });
  assert.equal(r.sev, SEV.CRITICAL); assert.match(r.text, /ETH→X1 3, X1→ETH 3/);
  assert.equal(pending({ items: six.slice(0, 5), now }).sev, SEV.WARN);
});

test("heartbeat: up OK, down/grace CRITICAL, new/paused WARN", () => {
  assert.equal(heartbeat({ status: "up" }).sev, SEV.OK);
  assert.equal(heartbeat({ status: "down" }).sev, SEV.CRITICAL);
  assert.equal(heartbeat({ status: "grace" }).sev, SEV.CRITICAL);
  assert.equal(heartbeat({ status: "new" }).sev, SEV.WARN);
  assert.equal(heartbeat({ status: "paused" }).sev, SEV.WARN);
});

test("balance and unknown", () => {
  assert.equal(balance({ label: "r", unit: "XNT", value: 4.9, min: 5 }).sev, SEV.WARN);
  assert.equal(balance({ label: "r", unit: "XNT", value: 5, min: 5 }).sev, SEV.OK);
  assert.equal(unknown({ check: "pending", lastOk: 0, now: 600 }), null);
  assert.equal(unknown({ check: "pending", lastOk: 0, now: 601 }).sev, SEV.WARN);
});

test("step: alarm once, escalate, repeat after repeatSec, back to normal once", () => {
  const st = newState(), c = (sev) => [{ key: "pending", sev, text: "t" }];
  step(st, { conds: c(SEV.WARN), now: 0, label: "L" });
  assert.equal(st.outbox.length, 1); assert.match(st.outbox[0].text, /^\[L\] 🟠 WARN/);
  step(st, { conds: c(SEV.WARN), now: 60 }); assert.equal(st.outbox.length, 1);
  step(st, { conds: c(SEV.CRITICAL), now: 120 }); assert.equal(st.outbox.length, 2); assert.match(st.outbox[1].text, /eskalacja/);
  step(st, { conds: c(SEV.WARN), now: 180 }); assert.equal(st.outbox.length, 2);   // no de-escalation spam
  step(st, { conds: c(SEV.CRITICAL), now: 120 + DEFAULTS.repeatSec }); assert.equal(st.outbox.length, 3); assert.match(st.outbox[2].text, /nadal CRITICAL/);
  assert.equal(pingKind(st), "fail");
  step(st, { conds: c(SEV.OK), now: 4000 }); assert.equal(st.outbox.length, 4); assert.match(st.outbox[3].text, /wróciło do normy/);
  assert.deepEqual(st.active, {}); assert.equal(pingKind(st), "ok");
  step(st, { conds: c(SEV.OK), now: 4100 }); assert.equal(st.outbox.length, 4);
});

test("step: an active alarm whose check failed this cycle stays; unknown:<check> clears when not raised", () => {
  const st = newState();
  step(st, { conds: [{ key: "coverage", sev: SEV.CRITICAL, text: "x" }, { key: "unknown:pending", sev: SEV.WARN, text: "u" }], now: 0 });
  step(st, { conds: [], now: 60 });
  assert.ok(st.active.coverage); assert.equal(st.active["unknown:pending"], undefined);
  assert.match(st.outbox.at(-1).text, /pending znowu sprawdzane/);
});

test("rate limit holds back WARN/OK but never CRITICAL", () => {
  const st = newState(), cfg = { ...DEFAULTS, maxPerWindow: 2, windowSec: 600 };
  for (let i = 0; i < 4; i++) st.outbox.push({ sev: SEV.WARN, text: "w" + i });
  let n = 0, idx;
  while ((idx = nextToSend(st, 10, cfg)) !== null) { markSent(st, idx, 10); n++; }
  assert.equal(n, 2); assert.equal(st.outbox.length, 2);
  st.outbox.push({ sev: SEV.CRITICAL, text: "c" });
  idx = nextToSend(st, 11, cfg); assert.equal(st.outbox[idx].text, "c"); markSent(st, idx, 11);
  assert.equal(nextToSend(st, 12, cfg), null);   // WARN still held back
  assert.equal(nextToSend(st, 700, cfg), 0);     // window passed
});

test("ABI bytes, X1 dispatch slot, padding, units", () => {
  const msg = Buffer.from("0102030405", "hex");
  const data = "0x" + "20".padStart(64, "0") + "5".padStart(64, "0") + msg.toString("hex").padEnd(64, "0");
  assert.deepEqual(abiBytes(data), msg);
  const acc = Buffer.alloc(60); acc.writeBigUInt64LE(200486691n, 13);
  assert.equal(dispatchSlot(acc), 200486691);
  assert.equal(pad32("0xAbC"), "0x" + "abc".padStart(64, "0"));
  assert.equal(fmtUnits(1234567n * 10n ** 17n, 18), "123 456,7");
});
