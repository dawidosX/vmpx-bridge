// Public RPC limits (6 Dec 2026): the free Sepolia gateways answer bursts with -32005 / HTTP 429 / "context canceled",
// and one such answer used to fail the whole evidence task (UNKNOWN). Pure helpers, no I/O of their own:
//  - errorClass(): what kind of failure an RPC error is (rate_limit / timeout / upstream / other);
//  - withRetry(): retries a READ with exponential backoff and random jitter, only for the transient classes, and only
//    while the task's budget lasts (check() throws when it is spent; the sleep is cut short by the task's signal);
//  - unknownClass(): one word for WHY a tick is UNKNOWN (log line and metric), evidence problems first.
// Nothing here judges evidence: a read that still fails after its retries fails exactly as before.

export const CLASSES = ["rate_limit", "timeout", "upstream", "other"];

/** RPC error message (or Error) -> "rate_limit" | "timeout" | "upstream" | "other" */
export function errorClass(e) {
  if (e && e.rpcClass) return e.rpcClass;
  const s = String((e && e.message) || e || "");
  if (/-32005|\bHTTP 429\b|status code 429|rate.?limit|RateLimit|too many requests/i.test(s)) return "rate_limit";
  if (/aborted due to timeout|TimeoutError|context canceled|context deadline exceeded/i.test(s)) return "timeout";
  if (/ErrFailsafeRetry|gave up retrying|-32603|\bHTTP 5\d\d\b|status code 5\d\d|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|block not found|empty answer|other side closed/i.test(s)) return "upstream";
  return "other";
}

export const DEFAULT_RETRY = { retries: 3, baseMs: 1000, maxMs: 8000 };

/**
 * fn() with retries for transient classes. opts: { retries, baseMs, maxMs, sleep(ms) (may reject when the task is
 * aborted), random() in [0,1), check() (throws when the task's budget is spent), onRetry(cls, attempt, delayMs, err) }.
 * Delay before attempt n+1 = min(maxMs, baseMs * 2^n) * (0.5 + random()) -> 0.5x..1.5x (jitter).
 */
export async function withRetry(fn, opts = {}) {
  const o = { ...DEFAULT_RETRY, random: Math.random, check: () => {}, onRetry: () => {}, ...opts };
  for (let n = 0; ; n++) {
    try {
      return await fn();
    } catch (e) {
      o.check();                                   // the task was aborted: its error wins, no retry
      const cls = errorClass(e);
      if (cls === "other" || n >= o.retries) throw e;
      const d = Math.round(Math.min(o.maxMs, o.baseMs * 2 ** n) * (0.5 + o.random()));
      o.onRetry(cls, n + 1, d, e);
      await o.sleep(d);
      o.check();
    }
  }
}

/**
 * why a tick is UNKNOWN, from its reasons -> "evidence" | "rate_limit" | "timeout" | "upstream" | "other".
 * "evidence" (sources disagree, a candidate not confirmed, unresolved X1 messages, no second source) comes first:
 * those are about the bridge, not about the RPC, even when the confirmation itself failed on a limit.
 */
export function unknownClass(reasons = []) {
  const r = reasons.join("\n");
  if (/sources disagree|NOT confirmed|not resolved|second Ethereum log source not configured/.test(r)) return "evidence";
  const failed = reasons.filter((x) => /read failed|failed:|time budget spent/.test(x));
  for (const c of ["rate_limit", "timeout", "upstream"]) if (failed.some((x) => errorClass(x) === c)) return c;
  if (failed.some((x) => /time budget spent/.test(x))) return "timeout";
  return "other";
}
