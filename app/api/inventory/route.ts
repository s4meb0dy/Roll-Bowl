import { revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { applyUpdate } from "@/lib/inventory/server";
import {
  INVENTORY_CACHE_TAG,
  readInventoryCached,
} from "@/lib/inventory/cached";
import type { InventoryUpdateRequest } from "@/lib/inventory/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { verifyAdminPin } from "@/lib/admin/pinServer";

const INVENTORY_GET_CACHE_CONTROL =
  "public, max-age=30, s-maxage=30, stale-while-revalidate=60";

export async function GET(req: Request) {
  const sinceUpdatedAt =
    new URL(req.url).searchParams.get("sinceUpdatedAt")?.trim() ?? "";

  const state = await readInventoryCached();

  if (sinceUpdatedAt && sinceUpdatedAt === state.updatedAt) {
    return NextResponse.json(
      { updatedAt: state.updatedAt, unchanged: true },
      { headers: { "Cache-Control": INVENTORY_GET_CACHE_CONTROL } }
    );
  }

  return NextResponse.json(state, {
    headers: { "Cache-Control": INVENTORY_GET_CACHE_CONTROL },
  });
}

export async function POST(req: Request) {
  const pin = req.headers.get("x-admin-pin");
  if (!verifyAdminPin(pin ?? "")) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  const update = body as Partial<InventoryUpdateRequest>;
  if (
    !update ||
    (update.kind !== "item" && update.kind !== "category") ||
    typeof update.id !== "string" ||
    typeof update.available !== "boolean"
  ) {
    return NextResponse.json({ error: "invalid_body" }, { status: 400 });
  }

  try {
    const state = await applyUpdate(update as InventoryUpdateRequest);
    revalidateTag(INVENTORY_CACHE_TAG);
    return NextResponse.json(state, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown_error";
    return NextResponse.json({ error: message }, { status: 409 });
  }
}
