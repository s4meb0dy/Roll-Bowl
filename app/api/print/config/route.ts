import "@/lib/orders/ensureKvEnv";
import { NextResponse } from "next/server";
import { requireAdminAuth } from "@/lib/admin/requireAdminAuth";
import { isOrderInboxConfigured } from "@/lib/orders/inboxConfig";
import {
  isSdpHealthy,
  isServerDirectPrintEnabled,
  SDP_HEALTHY_MS,
  serverDirectPrintId,
} from "@/lib/orders/printQueueStore";
import { readPrintConfigSnapshot } from "@/lib/orders/printConfigCached";
import { isPrintQuietHours } from "@/lib/orders/printQuietHours";

const CONFIG_CACHE_CONTROL = "private, max-age=5, no-cache";

/**
 * Kitchen board uses this to decide:
 *  - SDP configured?
 *  - Is the venue printer actually polling us (healthy)?
 * If configured but unhealthy → fall back to local ePOS so orders still print.
 */
export async function GET(req: Request) {
  const auth = requireAdminAuth(req);
  if (auth) return auth;

  const enabled = isServerDirectPrintEnabled();
  const configuredId = serverDirectPrintId();
  let telemetry = null;
  let queueDepth = 0;
  let healthy = false;
  const inboxOk = isOrderInboxConfigured();

  if (enabled && inboxOk) {
    try {
      const snapshot = await readPrintConfigSnapshot();
      telemetry = snapshot.telemetry;
      queueDepth = snapshot.queueDepth;
      healthy = isSdpHealthy(telemetry);
    } catch (e) {
      console.error("[print/config]", e);
    }
  }

  const secondsSincePoll =
    telemetry?.lastPollAt != null
      ? Math.round((Date.now() - telemetry.lastPollAt) / 1000)
      : null;

  return NextResponse.json(
    {
      enabled,
      /** Use server queue only when the printer is actively polling. */
      healthy,
      useServerPrint: enabled && healthy,
      inboxOk,
      queueDepth,
      healthyWindowSec: Math.round(SDP_HEALTHY_MS / 1000),
      configuredIdSet: Boolean(configuredId),
      /** Hint length only — never expose the full secret in the client. */
      configuredIdLength: configuredId?.length ?? 0,
      lastPollSecAgo: secondsSincePoll,
      lastPollIdReceived: telemetry?.lastPollId ?? null,
      lastIdMatch: telemetry?.lastIdMatch ?? null,
      lastConnectionType: telemetry?.lastConnectionType ?? null,
      lastJobServedSecAgo:
        telemetry?.lastJobServedAt != null
          ? Math.round((Date.now() - telemetry.lastJobServedAt) / 1000)
          : null,
      pollCount: telemetry?.pollCount ?? 0,
      lastSetResponseSecAgo:
        telemetry?.lastSetResponseAt != null
          ? Math.round((Date.now() - telemetry.lastSetResponseAt) / 1000)
          : null,
      lastSetResponseSuccess: telemetry?.lastSetResponseSuccess ?? null,
      lastSetResponseCode: telemetry?.lastSetResponseCode ?? null,
      hint: !enabled
        ? "sdp_disabled"
        : !inboxOk
          ? "inbox_missing"
          : !telemetry?.lastPollAt
            ? "printer_never_polled"
            : telemetry.lastIdMatch === false
              ? "id_mismatch"
              : !healthy
                ? isPrintQuietHours()
                  ? "printer_quiet"
                  : "printer_stale"
                : "ok",
    },
    { headers: { "Cache-Control": CONFIG_CACHE_CONTROL } }
  );
}

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
