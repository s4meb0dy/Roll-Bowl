import { unstable_cache } from "next/cache";
import {
  getPrintQueueDepth,
  readPrintTelemetry,
} from "./printQueueStore";

export const PRINT_CONFIG_CACHE_TAG = "print-config";

/** Short-lived cache for admin SDP status — cuts Redis reads on 20s kitchen polls. */
export const readPrintConfigSnapshot = unstable_cache(
  async () => {
    const [telemetry, queueDepth] = await Promise.all([
      readPrintTelemetry(),
      getPrintQueueDepth(),
    ]);
    return { telemetry, queueDepth };
  },
  ["print-config-snapshot"],
  { revalidate: 10, tags: [PRINT_CONFIG_CACHE_TAG] }
);
