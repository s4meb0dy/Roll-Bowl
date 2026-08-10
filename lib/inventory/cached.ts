import { unstable_cache } from "next/cache";
import { loadInventoryState } from "./persistence";

export const INVENTORY_CACHE_TAG = "inventory";

/** Short-lived server cache for public GET /api/inventory — cuts Redis reads. */
export const readInventoryCached = unstable_cache(
  async () => loadInventoryState(),
  ["inventory-state"],
  { revalidate: 15, tags: [INVENTORY_CACHE_TAG] }
);
