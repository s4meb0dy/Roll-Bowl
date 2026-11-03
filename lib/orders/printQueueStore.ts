import "@/lib/orders/ensureKvEnv";
import { getInboxRedis } from "./inboxRedis";

/**
 * Server-side print queue for Epson **Server Direct Print** (SDP).
 *
 * The TM-m30III periodically polls `/api/print/poll`. Telemetry (last poll /
 * ID match / SetResponse codes) lets the kitchen UI prefer SDP when healthy
 * and fall back to local ePOS only when the printer is not reaching the server.
 * Do not run local ePOS and SDP at the same time — Epson returns EX_BADPORT.
 */

const KEY_QUEUE = "print:queue";
const KEY_INFLIGHT = "print:inflight";
const KEY_SEEN = (id: string) => `print:seen:${id}`;
const KEY_ATTEMPTS = (id: string) => `print:attempts:${id}`;
const KEY_JOBMAP = (jobId: string) => `print:jobmap:${jobId}`;
const KEY_TELEMETRY = "print:telemetry";

/** Special queue sentinel — poll serves a minimal SDP test ticket. */
export const SDP_TEST_JOB_ID = "__sdp_test__";

/** Re-send an in-flight job if the printer hasn't reported a result in this long. */
const INFLIGHT_TIMEOUT_MS = 45_000;
const MAX_PRINT_ATTEMPTS = 6;
const SEEN_TTL_S = 3600;
const ATTEMPTS_TTL_S = 3600;
/** Printer is considered "live" if it polled within this window. */
export const SDP_HEALTHY_MS = 300_000;
/**
 * Epson polls every ~3–5 s. Writing telemetry on every poll is ~17k Redis
 * round-trips/day — the single largest serverless CPU sink. Flush at most this
 * often when only the poll counter would change.
 */
const TELEMETRY_POLL_FLUSH_MS = 30_000;

/** Last poll telemetry this instance wrote (Fluid reuses instances between polls). */
let lastPollFlush: { key: string; at: number } | null = null;

type Inflight = { orderId: string; sentAt: number };

export type PrintTelemetry = {
  lastPollAt: number | null;
  lastPollId: string | null;
  lastIdMatch: boolean | null;
  lastConnectionType: string | null;
  lastJobServedAt: number | null;
  lastJobOrderId: string | null;
  pollCount: number;
  /** Last SetResponse from the printer (print result). */
  lastSetResponseAt: number | null;
  lastSetResponseSuccess: boolean | null;
  lastSetResponseCode: string | null;
  lastSetResponseJobId: string | null;
};

const EMPTY_TELEMETRY: PrintTelemetry = {
  lastPollAt: null,
  lastPollId: null,
  lastIdMatch: null,
  lastConnectionType: null,
  lastJobServedAt: null,
  lastJobOrderId: null,
  pollCount: 0,
  lastSetResponseAt: null,
  lastSetResponseSuccess: null,
  lastSetResponseCode: null,
  lastSetResponseJobId: null,
};

/** True when Server Direct Print is enabled (the printer ID env is configured). */
export function isServerDirectPrintEnabled(): boolean {
  return Boolean(process.env.SERVER_DIRECT_PRINT_ID?.trim());
}

/** Normalize IDs from Vercel / Web Config (quotes, BOM, zero-width chars). */
export function normalizePrintId(raw: string | null | undefined): string {
  if (!raw) return "";
  let s = raw.replace(/^\uFEFF/, "").trim();
  // Accidental wrapping quotes when pasting into Vercel env UI.
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s.replace(/[\u200B-\u200D\uFEFF]/g, "");
}

/** The shared secret / printer ID the TM printer sends in every SDP request. */
export function serverDirectPrintId(): string | null {
  const id = normalizePrintId(process.env.SERVER_DIRECT_PRINT_ID);
  return id || null;
}

/** Case-insensitive ID compare — common Web Config / env typos. */
export function idsMatch(received: string, configured: string): boolean {
  return (
    normalizePrintId(received).toLowerCase() ===
    normalizePrintId(configured).toLowerCase()
  );
}

/**
 * Returns `{1, inflightJson}` when a job is in flight, `{2, orderId}` after
 * popping the next queued job, or nil when there is nothing to do.
 */
const CLAIM_PEEK_SCRIPT = `
local inflight = redis.call('GET', KEYS[1])
if inflight then return {1, inflight} end
local id = redis.call('LPOP', KEYS[2])
if id then return {2, id} end
return nil
`;

async function readInflight(): Promise<Inflight | null> {
  const redis = getInboxRedis();
  return parseInflight(await redis.get(KEY_INFLIGHT));
}

function parseInflight(raw: unknown): Inflight | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Inflight;
    } catch {
      return null;
    }
  }
  return raw as Inflight;
}

function parseTelemetryRaw(raw: unknown): PrintTelemetry {
  if (!raw) return { ...EMPTY_TELEMETRY };
  if (typeof raw === "string") {
    try {
      return {
        ...EMPTY_TELEMETRY,
        ...(JSON.parse(raw) as Partial<PrintTelemetry>),
      };
    } catch {
      return { ...EMPTY_TELEMETRY };
    }
  }
  return { ...EMPTY_TELEMETRY, ...(raw as Partial<PrintTelemetry>) };
}

export async function readPrintTelemetry(): Promise<PrintTelemetry> {
  try {
    const redis = getInboxRedis();
    const raw = await redis.get(KEY_TELEMETRY);
    return parseTelemetryRaw(raw);
  } catch {
    return { ...EMPTY_TELEMETRY };
  }
}

async function writePrintTelemetry(patch: Partial<PrintTelemetry>): Promise<void> {
  try {
    const redis = getInboxRedis();
    const prev = await readPrintTelemetry();
    await redis.set(KEY_TELEMETRY, { ...prev, ...patch });
  } catch (e) {
    console.error("[print] telemetry write failed", e);
  }
}

/** Record printer polls so the kitchen can diagnose SDP (throttled — see TELEMETRY_POLL_FLUSH_MS). */
export async function recordPrinterPoll(opts: {
  id: string;
  connectionType: string;
  matched: boolean;
}): Promise<void> {
  const now = Date.now();
  const id = opts.id.slice(0, 64);
  const connectionType = opts.connectionType.slice(0, 40);
  const flushKey = `${id}\n${opts.matched}\n${connectionType}`;

  // Same values flushed recently by this instance — skip Redis entirely
  // (previously every poll paid a GET just to decide this).
  if (
    lastPollFlush &&
    lastPollFlush.key === flushKey &&
    now - lastPollFlush.at < TELEMETRY_POLL_FLUSH_MS
  ) {
    return;
  }

  try {
    const redis = getInboxRedis();
    const prev = await readPrintTelemetry();
    const idChanged = prev.lastPollId !== id;
    const matchChanged = prev.lastIdMatch !== opts.matched;
    const connChanged = prev.lastConnectionType !== connectionType;
    const stale =
      !prev.lastPollAt || now - prev.lastPollAt >= TELEMETRY_POLL_FLUSH_MS;

    // Skip the Redis write when nothing meaningful changed and we flushed recently.
    if (!idChanged && !matchChanged && !connChanged && !stale) {
      lastPollFlush = { key: flushKey, at: prev.lastPollAt ?? now };
      return;
    }

    await redis.set(KEY_TELEMETRY, {
      ...prev,
      lastPollAt: now,
      lastPollId: id,
      lastIdMatch: opts.matched,
      lastConnectionType: connectionType,
      pollCount: (prev.pollCount ?? 0) + 1,
    });
    lastPollFlush = { key: flushKey, at: now };
  } catch (e) {
    console.error("[print] telemetry write failed", e);
  }
}

export async function recordJobServed(orderId: string): Promise<void> {
  await writePrintTelemetry({
    lastJobServedAt: Date.now(),
    lastJobOrderId: orderId,
  });
}

/** Persist the printer's SetResponse so the kitchen UI can show EX_BADPORT etc. */
export async function recordSetResponse(opts: {
  success: boolean;
  code: string;
  jobId: string;
}): Promise<void> {
  await writePrintTelemetry({
    lastSetResponseAt: Date.now(),
    lastSetResponseSuccess: opts.success,
    lastSetResponseCode: opts.code.slice(0, 80) || (opts.success ? "OK" : "FAILED"),
    lastSetResponseJobId: opts.jobId.slice(0, 40),
  });
}

export async function getPrintQueueDepth(): Promise<number> {
  try {
    const redis = getInboxRedis();
    const n = await redis.llen(KEY_QUEUE);
    return typeof n === "number" ? n : 0;
  } catch {
    return 0;
  }
}

/** True when the venue printer has polled recently with a matching ID. */
export function isSdpHealthy(telemetry: PrintTelemetry): boolean {
  if (!telemetry.lastPollAt || !telemetry.lastIdMatch) return false;
  return Date.now() - telemetry.lastPollAt < SDP_HEALTHY_MS;
}

/**
 * Queue an order for printing. De-duplicated for a short window so a retried
 * "accept" PATCH doesn't enqueue twice. Pass `force` for a manual re-print.
 */
export async function enqueuePrintJob(
  orderId: string,
  opts?: { force?: boolean }
): Promise<void> {
  const redis = getInboxRedis();
  if (opts?.force) {
    await redis.del(KEY_ATTEMPTS(orderId));
    await redis.del(KEY_SEEN(orderId));
    // A forced re-print must not wait behind a stuck in-flight job.
    await redis.del(KEY_INFLIGHT);
  } else {
    const fresh = (await redis.set(KEY_SEEN(orderId), 1, {
      nx: true,
      ex: SEEN_TTL_S,
    })) as "OK" | null;
    if (fresh !== "OK") return; // already enqueued recently
  }
  await redis.rpush(KEY_QUEUE, orderId);
}

/** Map Epson printjobid → order id (SetResponse only returns the printjobid). */
export async function rememberPrintJobMapping(
  printJobId: string,
  orderId: string
): Promise<void> {
  try {
    const redis = getInboxRedis();
    await redis.set(KEY_JOBMAP(printJobId), orderId, { ex: ATTEMPTS_TTL_S });
  } catch (e) {
    console.error("[print] jobmap write failed", e);
  }
}

export async function resolveOrderIdFromPrintJobId(
  printJobId: string
): Promise<string | null> {
  if (!printJobId) return null;
  try {
    const redis = getInboxRedis();
    const mapped = await redis.get(KEY_JOBMAP(printJobId));
    if (typeof mapped === "string" && mapped) return mapped;
  } catch {
    /* fall through */
  }
  return printJobId;
}

/**
 * Claim the next order id to print, moving it to the in-flight slot. Returns
 * null when nothing is ready (queue empty, or a job is already in flight and
 * hasn't timed out yet).
 */
export async function claimNextPrintJob(): Promise<string | null> {
  const redis = getInboxRedis();

  // One round-trip for the idle case (nothing in flight, queue empty), which
  // is what almost every poll sees. The script only reads / pops; the in-flight
  // bookkeeping below is unchanged.
  const peek = (await redis.eval(CLAIM_PEEK_SCRIPT, [KEY_INFLIGHT, KEY_QUEUE], [])) as
    | [number, unknown]
    | null;
  if (!peek) return null;

  if (peek[0] === 2) {
    const orderId = peek[1] == null ? "" : String(peek[1]);
    if (!orderId) return null;
    await redis.set(KEY_INFLIGHT, { orderId, sentAt: Date.now() } satisfies Inflight);
    return orderId;
  }

  const inflight = parseInflight(peek[1]);
  if (inflight) {
    if (Date.now() - inflight.sentAt < INFLIGHT_TIMEOUT_MS) {
      return null; // still waiting for the printer's result
    }
    // Timed out — the printer never confirmed. Put it back at the front.
    await redis.del(KEY_INFLIGHT);
    await redis.lpush(KEY_QUEUE, inflight.orderId);
  }

  const popped = await redis.lpop(KEY_QUEUE);
  const orderId = popped == null ? "" : String(popped);
  if (!orderId) return null;
  await redis.set(KEY_INFLIGHT, { orderId, sentAt: Date.now() } satisfies Inflight);
  return orderId;
}

/**
 * Record the result the printer reported for a job. On success the in-flight
 * slot is cleared; on failure the job is re-queued (bounded by MAX attempts).
 * Returns the order id that was completed (or null).
 */
export async function completePrintJob(
  orderId: string,
  success: boolean
): Promise<string | null> {
  const redis = getInboxRedis();

  const inflight = await readInflight();
  const resolvedId =
    inflight && (inflight.orderId === orderId || !orderId)
      ? inflight.orderId
      : orderId || inflight?.orderId || null;

  if (inflight && (!orderId || inflight.orderId === orderId)) {
    await redis.del(KEY_INFLIGHT);
  } else if (inflight && resolvedId === inflight.orderId) {
    await redis.del(KEY_INFLIGHT);
  }

  if (!resolvedId) return null;

  if (success) {
    await redis.del(KEY_ATTEMPTS(resolvedId));
    await redis.del(KEY_SEEN(resolvedId));
    return resolvedId;
  }

  const attempts = (await redis.incr(KEY_ATTEMPTS(resolvedId))) as number;
  await redis.expire(KEY_ATTEMPTS(resolvedId), ATTEMPTS_TTL_S);
  if (attempts < MAX_PRINT_ATTEMPTS) {
    await redis.rpush(KEY_QUEUE, resolvedId);
  }
  return resolvedId;
}
