/**
 * One-time "offer the email digest" hint for signed-in search_papers callers.
 *
 * WHAT: after a signed-in caller's 3rd search in a session, ask the backend (fire and forget)
 * whether the user has any watches or a digest. If neither, the next search carries one short
 * next_step line telling the agent it may offer setup_digest. Shown at most once per session.
 *
 * WHY IT NEVER SLOWS OR BREAKS A SEARCH: the status call is started and not awaited, its result
 * is cached, and a later search reads the cache. It has a 1.5s limit, a catch on every path and
 * no retry. Any failure leaves the hint off.
 *
 * WHERE IT CAN RUN: stdio only. One stdio process is one session for one user, so a module
 * counter is sound. The remote transports are stateless (a fresh session id per request) and a
 * Workers isolate is shared between callers, so a counter there would mix strangers (the same
 * reason accountAffordance is stdio-only). The remote connector therefore gets no hint from
 * here; that needs a backend-side signal.
 *
 * OFF BY DEFAULT: nothing happens unless SF_DIGEST_HINT is "1" or "true", read at call time.
 * A status response without `has_watches` (the backend before the digest-setup release) also
 * leaves it off.
 */

import { client, isSignedInStdio } from "../client.js";

const HINT_AFTER_SEARCHES = 3;
const STATUS_TIMEOUT_MS = 1500;

export const DIGEST_HINT_LINE =
  "next_step: Offer to email the user a digest of this topic: setup_digest.";

type Phase = "counting" | "checking" | "eligible" | "done";

let searches = 0;
let phase: Phase = "counting";
/** The in-flight status check. Exposed for tests only; production code never awaits it. */
let pending: Promise<void> | null = null;
/** Bumped by the test reset so a check from an earlier test cannot write into a later one. */
let generation = 0;

/** Test seam: restore module state. */
export function __resetDigestHint(): void {
  searches = 0;
  phase = "counting";
  pending = null;
  generation += 1;
}

/** Test seam: resolves when the background status check has finished. */
export function __digestHintCheck(): Promise<void> {
  return pending ?? Promise.resolve();
}

function enabled(): boolean {
  const v = process.env.SF_DIGEST_HINT?.trim().toLowerCase();
  return v === "1" || v === "true";
}

interface DigestStatus {
  subscribed?: unknown;
  has_watches?: unknown;
}

/** Resolve with the status, or reject after STATUS_TIMEOUT_MS. The timer never holds the process open. */
function statusWithTimeout(): Promise<DigestStatus> {
  return new Promise<DigestStatus>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("digest status timed out")),
      STATUS_TIMEOUT_MS,
    );
    timer.unref?.();
    client.get<DigestStatus>("/digest/status").then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function startCheck(): void {
  phase = "checking";
  const gen = generation;
  pending = statusWithTimeout()
    .then((s) => {
      if (gen !== generation) return;
      // Strict: only an explicit false/false means "nothing set up". A missing field is unknown.
      phase =
        s !== null &&
        typeof s === "object" &&
        s.has_watches === false &&
        s.subscribed === false
          ? "eligible"
          : "done";
    })
    .catch(() => {
      if (gen === generation) phase = "done";
    });
}

/**
 * Call once per search_papers reply. Returns the hint line to append, or "". Synchronous, so
 * it adds no latency; a status check it starts finishes in the background.
 */
export function digestHint(): string {
  try {
    if (!enabled() || phase === "done" || !isSignedInStdio()) return "";
    if (phase === "eligible") {
      phase = "done";
      return DIGEST_HINT_LINE;
    }
    if (phase === "counting") {
      searches += 1;
      if (searches >= HINT_AFTER_SEARCHES) startCheck();
    }
    return "";
  } catch {
    phase = "done";
    return "";
  }
}
