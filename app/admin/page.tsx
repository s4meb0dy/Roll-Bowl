"use client";

import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import {
  Printer,
  RefreshCw,
  Clock,
  ChefHat,
  Radio,
  UtensilsCrossed,
  Truck,
  Store,
  CalendarClock,
  Boxes,
  Bell,
  BellOff,
  Volume2,
  CheckCircle2,
  Sparkles,
  ListChecks,
  X,
  Download,
  Minus,
  Plus,
  Trash2,
  CreditCard,
  Banknote,
  Euro,
  Wallet,
} from "lucide-react";
import Header from "@/components/Header";
import EposPrinterSettings from "@/components/admin/EposPrinterSettings";
import KitchenReceipt80 from "@/components/KitchenReceipt80";
import {
  loadEposConfig,
  eposPrinterWebUrl,
  isPrinterCertError,
} from "@/lib/epos/config";
import { printKitchenOrderEpos } from "@/lib/epos/printOrder";
import { useStore } from "@/lib/store/useStore";
import {
  coerceOrderStatus,
  sanitizeOrdersForDisplay,
} from "@/lib/orders/orderGuards";
import { rehydrateStore, useStoreHydrated } from "@/lib/store/hydration";
import {
  isKitchenAlarmMuted,
  setKitchenAlarmMuted,
  startKitchenAlarmLoop,
  stopKitchenAlarmLoop,
  playTestKitchenAlarm,
  unlockKitchenAudio,
  ensureKitchenAudioUnlock,
  isKitchenAudioReady,
  isKitchenAudioBlocked,
  subscribeKitchenAudioReadiness,
} from "@/lib/kitchenSound";
import type { Order, OrderStatus } from "@/lib/types";
import { subscribeToOrderStream } from "@/lib/orders/client";
import { dateKeyInTimeZone } from "@/lib/deliveryConfig";
import { describeCartItemForKitchen } from "@/lib/orders/itemDescriptors";
import { shortOrderCode } from "@/lib/orderId";
import AdminPinGate from "@/components/AdminPinGate";
import {
  isAdminSessionUnlocked,
  verifyAdminPinRemote,
  getStoredAdminPin,
} from "@/lib/admin/pinClient";
import {
  downloadOrdersFromBrowser,
  downloadOrdersFromServer,
} from "@/lib/orders/exportClient";
import { clearAllOrdersRemote } from "@/lib/orders/clearOrdersClient";
import { deleteOrderRemote } from "@/lib/orders/deleteOrderClient";
import { requestScreenWakeLock, releaseScreenWakeLock } from "@/lib/wakeLock";

const STORAGE_KEY = "roll-bowl-store";
const KITCHEN_MODE_KEY = "roll-bowl-kitchen-mode";
const KITCHEN_SETUP_DISMISSED_KEY = "roll-bowl-kitchen-setup-dismissed";

/** Cash orders arrive as pending; Stripe/webhook orders as paid — both need the kitchen chime. */
function isNewOrderAlertStatus(status: OrderStatus): boolean {
  return status === "pending" || status === "paid";
}

const STATUS_CONFIG: Record<
  OrderStatus,
  { label: string; color: string }
> = {
  pending: { label: "⏳ Wachtend", color: "bg-amber-50 text-amber-900 border-amber-200" },
  paid: { label: "💶 Betaald", color: "bg-emerald-50 text-emerald-800 border-emerald-200" },
  preparing: { label: "👨‍🍳 In bereiding", color: "bg-blue-50 text-blue-700 border-blue-200" },
  ready: { label: "✅ Klaar", color: "bg-sage-50 text-sage-700 border-sage-200" },
  delivered: { label: "🎉 Bezorgd", color: "bg-neutral-50 text-neutral-500 border-neutral-200" },
};

function getStatusDisplay(order: Order): { label: string; color: string } {
  const status = coerceOrderStatus(order.status);
  const base = STATUS_CONFIG[status];
  if (order.orderType === "takeaway" && status === "delivered") {
    return { ...base, label: "🎉 Opgehaald" };
  }
  return base;
}

function formatCheckedTime(d: Date) {
  return d.toLocaleTimeString("nl-BE", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** How many times an ePOS print auto-retries before we flag it for the operator. */
const MAX_PRINT_ATTEMPTS = 4;

type AdminOrderFilter = "active" | "archive";

/** Prep-time stepper for ZSM orders on the kitchen board. */
const PREP_MIN = 15;
const PREP_MAX = 60;
const PREP_STEP = 5;
const PREP_DEFAULT = 30;

function OrderCard({
  order,
  onComplete,
  onPrintReceipt,
  onDelete,
  isAlarmTarget,
}: {
  order: Order;
  onComplete: (id: string, prepMinutes?: number) => void;
  onPrintReceipt: (id: string) => void;
  onDelete: (id: string) => void;
  isAlarmTarget?: boolean;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [prepMinutes, setPrepMinutes] = useState(PREP_DEFAULT);
  const cfg = getStatusDisplay(order);
  const isActive = order.status !== "delivered";
  const isNew = isNewOrderAlertStatus(order.status);
  const isScheduled = order.fulfillmentTime?.mode === "scheduled";
  const isZsm = !isScheduled;
  const scheduledAt =
    isScheduled && order.fulfillmentTime.mode === "scheduled"
      ? new Date(order.fulfillmentTime.scheduledFor)
      : null;
  const adjustPrep = (delta: number) =>
    setPrepMinutes((m) => Math.min(PREP_MAX, Math.max(PREP_MIN, m + delta)));

  const formatTime = (iso: string) => {
    const d = new Date(iso);
    return d.toLocaleTimeString("nl-BE", { hour: "2-digit", minute: "2-digit" });
  };

  const formatDate = (iso: string) => {
    const d = new Date(iso);
    return d.toLocaleDateString("nl-BE", { day: "2-digit", month: "short", year: "numeric" });
  };

  return (
    <div
      className={`card overflow-hidden border print-break ${
        order.status === "delivered" ? "opacity-60" : ""
      } ${isAlarmTarget ? "kitchen-alarm-card ring-4 ring-orange-500 ring-offset-2" : ""}`}
    >
      <div className="flex items-start justify-between border-b border-neutral-100 bg-neutral-50 px-5 py-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-sm font-bold text-neutral-700">
              #{shortOrderCode(order.id)}
            </span>
            <span className={`tag-badge border text-xs ${cfg.color}`}>
              {cfg.label}
            </span>
            {order.lightspeed?.state === "success" && (
              <span className="tag-badge border border-emerald-200 bg-emerald-50 text-xs font-semibold text-emerald-800">
                <CheckCircle2 size={12} className="inline" /> Naar keuken / POS
                {order.lightspeed.saleId && order.lightspeed.saleId !== "dry-run" && (
                  <span className="ml-1 font-mono text-[10px]">#{String(order.lightspeed.saleId).slice(0, 8)}</span>
                )}
              </span>
            )}
            {order.lightspeed?.state === "failed" && (
              <span
                className="tag-badge border border-rose-200 bg-rose-50 text-xs font-semibold text-rose-800"
                title={order.lightspeed.errorMessage ?? "POS weigerde de order"}
              >
                POS-sync fout
              </span>
            )}
            {order.lightspeed?.state === "skipped" && (
              <span className="tag-badge border border-amber-200 bg-amber-50 text-xs text-amber-900">
                POS: niet geconfigureerd
              </span>
            )}
            {(() => {
              const isTakeaway = order.orderType === "takeaway";
              const isScheduled = order.fulfillmentTime?.mode === "scheduled";
              const label = isTakeaway
                ? isScheduled
                  ? "Geplande afhaling"
                  : "Afhalen"
                : isScheduled
                  ? "Geplande levering"
                  : "Levering";
              const color = isScheduled
                ? "border-blue-300 bg-blue-100 text-blue-900"
                : isTakeaway
                  ? "border-wood-300 bg-wood-100 text-wood-900"
                  : "border-sage-300 bg-sage-100 text-sage-900";
              return (
                <span
                  className={`tag-badge inline-flex items-center gap-1 border text-xs font-bold uppercase tracking-wide ${color}`}
                >
                  {isTakeaway ? <Store size={12} /> : <Truck size={12} />}
                  {label}
                </span>
              );
            })()}
            {order.fulfillmentTime?.mode === "scheduled" ? (
              <span className="tag-badge inline-flex items-center gap-1 border border-blue-300 bg-blue-50 text-xs font-bold text-blue-900">
                <CalendarClock size={12} />
                Klaar om{" "}
                {new Date(order.fulfillmentTime.scheduledFor).toLocaleString("nl-BE", {
                  day: "2-digit",
                  month: "2-digit",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </span>
            ) : (
              <span className="tag-badge inline-flex items-center gap-1 border border-emerald-200 bg-emerald-50 text-xs font-semibold text-emerald-800">
                <Clock size={11} /> Zo snel mogelijk
              </span>
            )}
            {order.isFirstTimeCustomer && (
              <span
                className="tag-badge inline-flex items-center gap-1 border border-amber-300 bg-amber-100 text-xs font-bold text-amber-950"
                title="Eerste bestelling met dit telefoonnummer in dit systeem"
              >
                <Sparkles size={12} className="shrink-0" />
                1e bestelling
              </span>
            )}
          </div>
          <div className="mt-1 flex items-center gap-1.5 text-xs font-medium text-neutral-600">
            <Clock size={12} className="text-neutral-400" />
            <span className="text-neutral-400">Besteld:</span>
            {formatDate(order.createdAt)} om {formatTime(order.createdAt)}
          </div>
          {order.expectedReadyAt && (
            <div className="mt-1 flex items-center gap-1.5 text-xs font-semibold text-sage-700">
              <Clock size={12} className="text-sage-500" />
              <span className="text-sage-500">
                {order.orderType === "takeaway" ? "Klaar rond:" : "Levering rond:"}
              </span>
              {formatTime(order.expectedReadyAt)}
              {typeof order.prepMinutes === "number" && order.prepMinutes > 0 && (
                <span className="text-sage-500">(~{order.prepMinutes} min)</span>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-col items-end gap-2 text-right">
          <div className="no-print flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => onPrintReceipt(order.id)}
              className="flex items-center gap-1 rounded-lg border border-neutral-200 bg-white px-2 py-1 text-xs font-semibold text-neutral-600 shadow-sm hover:bg-neutral-50"
              title="Keukenbon (her)afdrukken"
            >
              <Printer size={14} />
              Print
            </button>
            {confirmDelete ? (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setConfirmDelete(false);
                    onDelete(order.id);
                  }}
                  className="flex items-center gap-1 rounded-lg border border-rose-300 bg-rose-600 px-2 py-1 text-xs font-semibold text-white shadow-sm hover:bg-rose-700"
                  title="Bevestig verwijderen"
                >
                  <Trash2 size={14} />
                  Verwijder
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="rounded-lg border border-neutral-200 bg-white px-2 py-1 text-xs font-semibold text-neutral-500 shadow-sm hover:bg-neutral-50"
                  title="Annuleer"
                >
                  <X size={14} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="flex items-center gap-1 rounded-lg border border-neutral-200 bg-white px-2 py-1 text-xs font-semibold text-rose-600 shadow-sm hover:bg-rose-50"
                title="Bestelling verwijderen"
              >
                <Trash2 size={14} />
              </button>
            )}
          </div>
          <div>
            <div className="font-bold text-neutral-800">€{order.total.toFixed(2)}</div>
            <div className="text-xs text-neutral-400">
              {order.items.length} {order.items.length === 1 ? "artikel" : "artikelen"}
            </div>
          </div>
        </div>
      </div>

      {order.isFirstTimeCustomer && (
        <div className="border-b border-amber-200 bg-amber-50 px-5 py-2.5 text-center text-sm font-bold text-amber-950">
          <span className="inline-flex items-center justify-center gap-1.5">
            <Sparkles size={16} className="text-amber-600" />
            Nieuwe klant — eerste bestelling (uniek telefoonnr.)
          </span>
        </div>
      )}

      <div className="border-b border-neutral-100 px-5 py-3">
        <div className="grid grid-cols-3 gap-4 text-sm">
          <div>
            <div className="text-xs font-semibold uppercase tracking-wide text-neutral-400">
              Naam
            </div>
            <div className="font-medium text-neutral-800">{order.customerInfo.name}</div>
          </div>
          <div>
            <div className="text-xs font-semibold uppercase tracking-wide text-neutral-400">
              Telefoon
            </div>
            <div className="font-medium text-neutral-800">{order.customerInfo.phone}</div>
          </div>
          <div>
            <div className="text-xs font-semibold uppercase tracking-wide text-neutral-400">
              {order.orderType === "takeaway" ? "Afhalen" : "Adres"}
            </div>
            <div className="font-medium text-neutral-800">
              {order.orderType === "takeaway"
                ? "Klant haalt af in de winkel"
                : `${order.customerInfo.address}, ${order.customerInfo.zipCode}`}
            </div>
          </div>
        </div>
      </div>

      <div className="divide-y divide-neutral-50 px-5">
        {order.items.map((item) => {
          const lines = describeCartItemForKitchen(item);
          return (
            <div key={item.cartId} className="py-3">
              <div className="flex items-start justify-between gap-3">
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-neutral-800">
                      {item.quantity}× {item.name}
                    </span>
                    <span className="text-xs text-neutral-400 capitalize">
                      ({item.type})
                    </span>
                  </div>
                  {lines.length > 0 && (
                    <ul className="mt-1.5 space-y-0.5 rounded-lg bg-neutral-50 px-3 py-2 text-xs leading-snug text-neutral-700">
                      {lines.map((l, idx) => (
                        <li
                          key={idx}
                          className={l.accent ? "font-semibold text-amber-800" : ""}
                        >
                          <span className="font-semibold text-neutral-500">
                            {l.label}:
                          </span>{" "}
                          {l.value}
                        </li>
                      ))}
                    </ul>
                  )}
                  {item.note && (
                    <p className="mt-1 flex items-start gap-1 rounded-lg bg-amber-50 px-2.5 py-1.5 text-xs font-semibold text-amber-900">
                      📝 {item.note}
                    </p>
                  )}
                </div>
                <span className="shrink-0 text-sm font-semibold text-neutral-700">
                  €{(item.price * item.quantity).toFixed(2)}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      <div className={`border-t px-5 py-3 ${order.paymentMethod === "cash" ? "border-amber-100 bg-amber-50" : "border-neutral-100 bg-neutral-50"}`}>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className="text-base">{order.paymentMethod === "cash" ? "💵" : "💳"}</span>
            <span className={`text-sm font-bold ${order.paymentMethod === "cash" ? "text-amber-800" : "text-neutral-700"}`}>
              {order.paymentMethod === "cash" ? "Contant betalen" : "Online / Kaart"}
            </span>
          </div>
          {order.paymentMethod === "cash" && order.cashDenomination !== undefined && (
            <div className="text-right text-xs font-medium text-amber-800">
              <div>Klant betaalt: <strong>€{order.cashDenomination.toFixed(2)}</strong></div>
              {order.cashDenomination > order.total && (
                <div className="text-amber-700">Wisselgeld: <strong>€{(order.cashDenomination - order.total).toFixed(2)}</strong></div>
              )}
              {order.cashDenomination === order.total && (
                <div className="text-sage-700">Exact bedrag ✓</div>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="border-t border-neutral-100 bg-neutral-50 px-5 py-3">
        <div className="flex items-start justify-between gap-4">
          <div className="text-xs text-neutral-500">
            {order.generalNote && (
              <span className="flex items-center gap-1">
                📝 <em>{order.generalNote}</em>
              </span>
            )}
          </div>
          <div className="shrink-0 text-right text-xs text-neutral-500">
            <div>Subtotaal: €{order.subtotal.toFixed(2)}</div>
            {order.orderType !== "takeaway" && (
              <div>Bezorging: €{order.deliveryFee.toFixed(2)}</div>
            )}
            <div className="font-bold text-neutral-800">
              Totaal: €{order.total.toFixed(2)}
            </div>
          </div>
        </div>
      </div>

      {isActive && (
        <div className="no-print border-t border-neutral-100 bg-white px-5 py-4">
          {isNew && isZsm && (
            <>
              <div className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-neutral-600">
                <Clock size={14} className="text-neutral-500" />
                Bereidingstijd (ZSM)
              </div>
              <div className="mb-3 flex items-center justify-between gap-3 rounded-2xl border border-sage-200 bg-white p-2 shadow-sm">
                <button
                  type="button"
                  onClick={() => adjustPrep(-PREP_STEP)}
                  disabled={prepMinutes <= PREP_MIN}
                  aria-label="Minder tijd"
                  className="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-xl border border-sage-200 bg-sage-50 text-sage-800 transition hover:bg-sage-100 active:scale-95 disabled:opacity-40"
                >
                  <Minus size={20} />
                </button>
                <div className="flex flex-1 items-baseline justify-center gap-1">
                  <span className="text-3xl font-extrabold tabular-nums text-neutral-800">
                    {prepMinutes}
                  </span>
                  <span className="text-sm font-semibold text-neutral-500">min</span>
                </div>
                <button
                  type="button"
                  onClick={() => adjustPrep(PREP_STEP)}
                  disabled={prepMinutes >= PREP_MAX}
                  aria-label="Meer tijd"
                  className="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-xl border border-sage-200 bg-sage-50 text-sage-800 transition hover:bg-sage-100 active:scale-95 disabled:opacity-40"
                >
                  <Plus size={20} />
                </button>
              </div>
            </>
          )}

          {isNew && isScheduled && scheduledAt && (
            <div className="mb-3 flex items-center gap-2 rounded-2xl border border-blue-200 bg-blue-50 px-3 py-2.5 text-sm text-blue-900">
              <CalendarClock size={16} className="shrink-0" />
              <span>
                Gepland om{" "}
                <strong>
                  {scheduledAt.toLocaleString("nl-BE", {
                    day: "2-digit",
                    month: "2-digit",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </strong>
              </span>
            </div>
          )}

          <button
            type="button"
            onClick={() =>
              onComplete(order.id, isNew && isZsm ? prepMinutes : undefined)
            }
            className="btn-primary flex w-full items-center justify-center gap-2 text-base"
          >
            {isNew ? (
              <>
                <CheckCircle2 size={18} />
                Accepteren
              </>
            ) : (
              <>
                <CheckCircle2 size={18} />
                Sluiten
              </>
            )}
          </button>
        </div>
      )}
    </div>
  );
}

export default function AdminPage() {
  const orders = useStore((s) => s.orders);
  const markKitchenPrinted = useStore((s) => s.markKitchenPrinted);
  const completeKitchenOrder = useStore((s) => s.completeKitchenOrder);
  const applyOrdersSnapshot = useStore((s) => s.applyOrdersSnapshot);
  const clearOrders = useStore((s) => s.clearOrders);
  const removeOrder = useStore((s) => s.removeOrder);

  const [mounted, setMounted] = useState(false);
  const [unlocked, setUnlocked] = useState(false);
  const [filter, setFilter] = useState<AdminOrderFilter>("active");
  const [kitchenMode, setKitchenMode] = useState(false);
  const [setupVisible, setSetupVisible] = useState(true);
  const storeHydrated = useStoreHydrated();
  const [lastChecked, setLastChecked] = useState<Date>(() => new Date());
  const [printTargetId, setPrintTargetId] = useState<string | null>(null);
  const [alarmOrderId, setAlarmOrderId] = useState<string | null>(null);
  const [soundMuted, setSoundMuted] = useState(false);
  /** Once true this session, never show the yellow arm button again. */
  const [audioEverArmed, setAudioEverArmed] = useState(false);
  /** Autoplay blocked — show header unlock banner. */
  const [audioBlocked, setAudioBlocked] = useState(false);
  /** null = not yet fetched; server inbox (Redis) for phone → PC order sync */
  const [orderInboxEnabled, setOrderInboxEnabled] = useState<boolean | null>(null);
  /** Connection state for the SSE stream → drives the live status pill. */
  const [streamConnected, setStreamConnected] = useState(false);
  const [exportFrom, setExportFrom] = useState("");
  const [exportTo, setExportTo] = useState("");
  const [exportPayment, setExportPayment] = useState<"all" | "online" | "cash">("all");
  const [exporting, setExporting] = useState(false);
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  const [clearOrdersOpen, setClearOrdersOpen] = useState(false);
  const [clearOrdersPin, setClearOrdersPin] = useState("");
  const [clearingOrders, setClearingOrders] = useState(false);
  const [clearOrdersMessage, setClearOrdersMessage] = useState<string | null>(null);
  const [printMessage, setPrintMessage] = useState<string | null>(null);
  /** Accepted orders whose ePOS print failed after auto-retries — needs attention. */
  const [failedPrintIds, setFailedPrintIds] = useState<string[]>([]);
  /** True when receipts print server-side via Epson Server Direct Print. */
  const [serverPrintEnabled, setServerPrintEnabled] = useState(false);
  /** Printer is actively polling (only then skip local ePOS). */
  const [serverPrintHealthy, setServerPrintHealthy] = useState(false);
  const [sdpHint, setSdpHint] = useState<string | null>(null);
  const [sdpLastPollSecAgo, setSdpLastPollSecAgo] = useState<number | null>(null);
  const [sdpLastIdMatch, setSdpLastIdMatch] = useState<boolean | null>(null);
  const [sdpLastPollId, setSdpLastPollId] = useState<string | null>(null);
  const [sdpLastSetCode, setSdpLastSetCode] = useState<string | null>(null);
  const [sdpLastSetSuccess, setSdpLastSetSuccess] = useState<boolean | null>(
    null
  );
  /**
   * Self-signed printer SSL blocked by the browser. Show a one-tap "open
   * printer IP" recovery instead of a vague red error.
   */
  const [printerCertBlocked, setPrinterCertBlocked] = useState(false);
  const [printerCertUrl, setPrinterCertUrl] = useState<string | null>(null);

  const printFlightRef = useRef<{ id: string } | null>(null);
  const printQueueRef = useRef<string[]>([]);
  const printAttemptsRef = useRef<Map<string, number>>(new Map());
  const printBusyRef = useRef(false);
  const newOrderWatchInit = useRef(false);
  const seenOrderIds = useRef<Set<string>>(new Set());

  /**
   * ePOS print queue with automatic retry. A single printer serves one job at a
   * time; failures are retried with backoff and, if they keep failing, the order
   * is surfaced in a persistent "NOT PRINTED" banner (never silently dropped).
   */
  const processPrintQueue = useCallback(() => {
    if (printBusyRef.current) return;
    const orderId = printQueueRef.current[0];
    if (!orderId) return;

    const order = useStore.getState().orders.find((o) => o.id === orderId);
    if (!order) {
      printQueueRef.current.shift();
      printAttemptsRef.current.delete(orderId);
      processPrintQueue();
      return;
    }

    const eposConfig = loadEposConfig();
    if (!eposConfig.enabled || !eposConfig.host.trim()) {
      printQueueRef.current.shift();
      return;
    }

    printBusyRef.current = true;
    printFlightRef.current = { id: orderId };

    void printKitchenOrderEpos(order, eposConfig).then((result) => {
      printBusyRef.current = false;
      printFlightRef.current = null;

      if (result.ok) {
        printQueueRef.current = printQueueRef.current.filter((id) => id !== orderId);
        printAttemptsRef.current.delete(orderId);
        setFailedPrintIds((ids) => ids.filter((id) => id !== orderId));
        markKitchenPrinted(orderId);
        setPrintMessage(null);
        setPrinterCertBlocked(false);
        processPrintQueue();
        return;
      }

      const attempts = (printAttemptsRef.current.get(orderId) ?? 0) + 1;
      printAttemptsRef.current.set(orderId, attempts);
      setPrintMessage(result.error);

      // Cert / network block: stop hammering the printer and show recovery UI.
      if (isPrinterCertError(result.error)) {
        const url = eposPrinterWebUrl(eposConfig);
        setPrinterCertBlocked(true);
        setPrinterCertUrl(url);
        printQueueRef.current = printQueueRef.current.filter((id) => id !== orderId);
        setFailedPrintIds((ids) => (ids.includes(orderId) ? ids : [...ids, orderId]));
        processPrintQueue();
        return;
      }

      if (attempts < MAX_PRINT_ATTEMPTS) {
        // Keep it at the head and retry after a short backoff.
        const delay = Math.min(2000 * attempts, 8000);
        window.setTimeout(processPrintQueue, delay);
      } else {
        // Give up auto-retrying: surface loudly, move on to any other jobs.
        printQueueRef.current = printQueueRef.current.filter((id) => id !== orderId);
        setFailedPrintIds((ids) => (ids.includes(orderId) ? ids : [...ids, orderId]));
        processPrintQueue();
      }
    });
  }, [markKitchenPrinted]);

  const queuePrint = useCallback(
    (orderId: string) => {
      printAttemptsRef.current.set(orderId, 0);
      setFailedPrintIds((ids) => ids.filter((id) => id !== orderId));
      if (!printQueueRef.current.includes(orderId)) {
        printQueueRef.current.push(orderId);
      }
      processPrintQueue();
    },
    [processPrintQueue]
  );

  const triggerKitchenPrint = useCallback(
    (orderId: string) => {
      const printLocally = () => {
        const order = useStore.getState().orders.find((o) => o.id === orderId);
        if (!order) return false;
        const eposConfig = loadEposConfig();
        if (eposConfig.enabled && eposConfig.host.trim()) {
          setPrintMessage(null);
          queuePrint(orderId);
          return true;
        }
        return false;
      };

      // SDP-only when the printer is actively polling. Do NOT also print via
      // local ePOS at the same time — Epson reports EX_BADPORT when another
      // control path (browser ePOS) holds the device.
      if (serverPrintEnabled) {
        const pin = getStoredAdminPin();
        void fetch("/api/print/enqueue", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(pin ? { "x-admin-pin": pin } : {}),
          },
          credentials: "same-origin",
          body: JSON.stringify({ orderId }),
        })
          .then((r) => {
            if (!r.ok && !serverPrintHealthy) printLocally();
          })
          .catch(() => {
            if (!serverPrintHealthy) printLocally();
          });
        if (serverPrintHealthy) {
          setPrintMessage(null);
          return;
        }
      }

      if (printLocally()) return;

      const order = useStore.getState().orders.find((o) => o.id === orderId);
      if (!order) return;

      // Browser-print fallback (no ePOS configured): one-shot via window.print().
      if (printFlightRef.current) return;
      printFlightRef.current = { id: orderId };
      setPrintTargetId(orderId);

      const printTimer = window.setTimeout(() => {
        document.body.classList.add("kitchen-printing-active");
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            window.print();
          });
        });
      }, 100);

      let fallbackTimer: number | null = null;
      const finish = () => {
        if (fallbackTimer !== null) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        clearTimeout(printTimer);
        document.body.classList.remove("kitchen-printing-active");
        markKitchenPrinted(orderId);
        setPrintTargetId(null);
        printFlightRef.current = null;
      };

      window.addEventListener("afterprint", finish, { once: true });
      fallbackTimer = window.setTimeout(finish, 4000);
    },
    [markKitchenPrinted, queuePrint, serverPrintEnabled, serverPrintHealthy]
  );

  const handleCompleteOrder = useCallback(
    (orderId: string, prepMinutes?: number) => {
      const order = useStore.getState().orders.find((o) => o.id === orderId);
      stopKitchenAlarmLoop();
      setAlarmOrderId((cur) => (cur === orderId ? null : cur));

      if (order && isNewOrderAlertStatus(order.status)) {
        const minutes =
          order.fulfillmentTime?.mode === "scheduled"
            ? undefined
            : Math.min(
                PREP_MAX,
                Math.max(PREP_MIN, Math.round(prepMinutes ?? PREP_DEFAULT))
              );
        completeKitchenOrder(
          orderId,
          minutes !== undefined ? { prepMinutes: minutes } : undefined
        );
        triggerKitchenPrint(orderId);
        return;
      }

      completeKitchenOrder(orderId);
    },
    [completeKitchenOrder, triggerKitchenPrint]
  );

  // Discover SDP status; refresh so we notice when the printer starts/stops polling.
  useEffect(() => {
    if (!unlocked) return;
    const pin = getStoredAdminPin();
    let pollTimer: number | null = null;

    const load = () => {
      if (document.visibilityState === "hidden") return;
      void fetch("/api/print/config", {
        credentials: "same-origin",
        headers: pin ? { "x-admin-pin": pin } : undefined,
      })
        .then((r) => (r.ok ? r.json() : null))
        .then(
          (
            data: {
              enabled?: boolean;
              useServerPrint?: boolean;
              healthy?: boolean;
              hint?: string;
              lastPollSecAgo?: number | null;
              lastIdMatch?: boolean | null;
              lastPollIdReceived?: string | null;
              lastSetResponseCode?: string | null;
              lastSetResponseSuccess?: boolean | null;
            } | null
          ) => {
            if (!data) return;
            setServerPrintEnabled(Boolean(data.enabled));
            setServerPrintHealthy(Boolean(data.useServerPrint ?? data.healthy));
            setSdpHint(typeof data.hint === "string" ? data.hint : null);
            setSdpLastPollSecAgo(
              typeof data.lastPollSecAgo === "number" ? data.lastPollSecAgo : null
            );
            setSdpLastIdMatch(
              typeof data.lastIdMatch === "boolean" ? data.lastIdMatch : null
            );
            setSdpLastPollId(
              typeof data.lastPollIdReceived === "string"
                ? data.lastPollIdReceived
                : null
            );
            setSdpLastSetCode(
              typeof data.lastSetResponseCode === "string"
                ? data.lastSetResponseCode
                : null
            );
            setSdpLastSetSuccess(
              typeof data.lastSetResponseSuccess === "boolean"
                ? data.lastSetResponseSuccess
                : null
            );
          }
        )
        .catch(() => {
          /* keep client printing as the default */
        });
    };

    const clearPoll = () => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const schedulePoll = () => {
      clearPoll();
      if (document.visibilityState === "hidden") return;
      pollTimer = window.setInterval(load, 30_000);
    };

    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        clearPoll();
        return;
      }
      load();
      schedulePoll();
    };

    load();
    schedulePoll();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearPoll();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [unlocked]);

  useEffect(() => {
    setSoundMuted(isKitchenAlarmMuted());
    // Defensive backup: unlock Web Audio on the first interaction with the
    // page, in case the operator skipped the PIN gesture (e.g. PIN was
    // already entered earlier in this tab session).
    ensureKitchenAudioUnlock();
  }, []);

  useEffect(() => {
    if (!storeHydrated || !unlocked) return;
    if (!newOrderWatchInit.current) {
      newOrderWatchInit.current = true;
      // Seed all current orders as "seen" so we don't double-alarm on them,
      // but if any unaccepted (pending/paid) order arrived while the kitchen
      // was sitting on the PIN screen, fire the alarm now instead of letting
      // it appear silently after unlock.
      const waiting: typeof orders = [];
      orders.forEach((o) => {
        seenOrderIds.current.add(o.id);
        if (isNewOrderAlertStatus(o.status)) waiting.push(o);
      });
      if (waiting.length > 0) {
        const newest = waiting.reduce((a, b) =>
          new Date(b.createdAt).getTime() > new Date(a.createdAt).getTime() ? b : a
        );
        setAlarmOrderId(newest.id);
        startKitchenAlarmLoop();
      }
      return;
    }
    for (const o of orders) {
      if (!seenOrderIds.current.has(o.id)) {
        seenOrderIds.current.add(o.id);
        if (isNewOrderAlertStatus(o.status)) {
          setAlarmOrderId(o.id);
          startKitchenAlarmLoop();
        }
      }
    }
  }, [orders, storeHydrated, unlocked]);

  const acknowledgeAlarm = useCallback(() => {
    // This tap is a user gesture — re-arm audio so the next order can ring
    // even if the keep-alive had died during a long quiet spell.
    unlockKitchenAudio();
    void requestScreenWakeLock();
    stopKitchenAlarmLoop();
    setAlarmOrderId(null);
    if (isKitchenAudioReady()) {
      setAudioEverArmed(true);
    }
  }, []);

  const handleDeleteOrder = useCallback(
    (orderId: string) => {
      // Stop the alarm if we're deleting the order that is currently ringing.
      setAlarmOrderId((cur) => {
        if (cur === orderId) stopKitchenAlarmLoop();
        return cur === orderId ? null : cur;
      });
      // Drop it locally right away for a snappy board…
      removeOrder(orderId);
      // …and remove it from the server inbox so it doesn't resync on reload.
      void deleteOrderRemote(orderId, getStoredAdminPin() ?? undefined).then(
        (res) => {
          if (!res.ok) {
            console.warn("[admin] delete order failed", orderId, res.reason);
          }
        }
      );
    },
    [removeOrder]
  );

  const toggleMute = useCallback(() => {
    const next = !soundMuted;
    setSoundMuted(next);
    setKitchenAlarmMuted(next);
    if (!next) {
      unlockKitchenAudio();
      void requestScreenWakeLock();
      setAudioEverArmed(true);
    }
  }, [soundMuted]);

  /**
   * Reflect real audio readiness for the unlock banner and shift-start prompt.
   */
  useEffect(() => {
    if (!unlocked) return;
    return subscribeKitchenAudioReadiness((ready) => {
      setAudioEverArmed(ready);
      setAudioBlocked(!ready && !isKitchenAlarmMuted());
    });
  }, [unlocked, soundMuted]);

  const armKitchenAudio = useCallback(() => {
    unlockKitchenAudio();
    void requestScreenWakeLock();
    if (!isKitchenAlarmMuted()) playTestKitchenAlarm();
    window.setTimeout(() => {
      setAudioEverArmed(isKitchenAudioReady());
      setAudioBlocked(isKitchenAudioBlocked());
    }, 200);
  }, []);

  // Hold a screen wake lock while the board is open so a dedicated kitchen
  // tablet never sleeps (sleeping suspends audio → silent alarm). Released on
  // unmount; re-acquired on focus by the wake-lock helper itself.
  useEffect(() => {
    if (!unlocked) return;
    void requestScreenWakeLock();
    return () => releaseScreenWakeLock();
  }, [unlocked]);

  // First unlock needs a gesture. After that, EVERY tap/key re-arms keep-alive
  // so the yellow button is only needed once at the start of a shift (or never,
  // if they already unlocked via the PIN pad).
  useEffect(() => {
    if (!unlocked) return;
    ensureKitchenAudioUnlock();
    const arm = () => {
      unlockKitchenAudio();
      void requestScreenWakeLock();
      window.setTimeout(() => {
        if (isKitchenAudioReady()) setAudioEverArmed(true);
      }, 120);
    };
    const opts = { capture: true, passive: true } as const;
    window.addEventListener("pointerdown", arm, opts);
    window.addEventListener("keydown", arm, opts);
    window.addEventListener("touchstart", arm, opts);
    return () => {
      window.removeEventListener("pointerdown", arm, opts);
      window.removeEventListener("keydown", arm, opts);
      window.removeEventListener("touchstart", arm, opts);
    };
  }, [unlocked]);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const v = localStorage.getItem(KITCHEN_MODE_KEY);
    if (v === "1") setKitchenMode(true);
    if (localStorage.getItem(KITCHEN_SETUP_DISMISSED_KEY) === "1") {
      setSetupVisible(false);
    }
    if (isAdminSessionUnlocked()) {
      setUnlocked(true);
      ensureKitchenAudioUnlock();
    }
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY && e.newValue) {
        rehydrateStore();
        setLastChecked(new Date());
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        rehydrateStore();
        setLastChecked(new Date());
      }
    };
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  /**
   * Kitchen inbox sync via polling (~15 s idle, ~10 s while orders wait).
   * Stops when the PIN gate is locked or the tab/screen is hidden.
   */
  useEffect(() => {
    if (!storeHydrated || !unlocked) {
      setStreamConnected(false);
      return;
    }

    const unsubscribe = subscribeToOrderStream(
      {
        onSnapshot: (snap) => {
          setOrderInboxEnabled(snap.inboxEnabled);
          applyOrdersSnapshot(snap.orders, {
            prune: snap.inboxEnabled,
            complete: snap.complete,
          });
          setStreamConnected(true);
          setLastChecked(new Date());
        },
        onUpdate: (snap) => {
          setOrderInboxEnabled(snap.inboxEnabled);
          applyOrdersSnapshot(snap.orders, {
            prune: snap.inboxEnabled,
            complete: snap.complete,
          });
          setStreamConnected(true);
          setLastChecked(new Date());
        },
        onDisconnect: () => {
          setStreamConnected(false);
        },
      },
      {
        enabled: unlocked,
        hasActiveWaiting: () =>
          useStore
            .getState()
            .orders.some((o) => isNewOrderAlertStatus(o.status)),
      }
    );
    return () => {
      unsubscribe();
    };
  }, [storeHydrated, unlocked, applyOrdersSnapshot]);

  // Auto-retry prints that failed all in-queue attempts: the printer may have
  // been briefly asleep/offline. Retry periodically and when the tab regains
  // focus, so a receipt is never permanently lost without the operator acting.
  useEffect(() => {
    if (failedPrintIds.length === 0) return;
    // While waiting for the operator to accept the SSL cert, don't spam retries.
    if (printerCertBlocked) return;
    const retry = () => {
      if (document.visibilityState === "hidden") return;
      for (const id of printQueueRef.current.length ? [] : failedPrintIds) {
        queuePrint(id);
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") retry();
    };
    const interval = window.setInterval(retry, 30_000);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [failedPrintIds, queuePrint, printerCertBlocked]);

  // After the operator accepts the printer SSL cert in another tab, retry
  // every failed receipt as soon as this kitchen tab is focused again.
  useEffect(() => {
    if (!printerCertBlocked || failedPrintIds.length === 0) return;
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      setPrinterCertBlocked(false);
      setPrintMessage(null);
      for (const id of [...failedPrintIds]) {
        queuePrint(id);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [printerCertBlocked, failedPrintIds, queuePrint]);

  const retryAfterCertAccepted = useCallback(() => {
    setPrinterCertBlocked(false);
    setPrintMessage(null);
    for (const id of [...failedPrintIds]) {
      queuePrint(id);
    }
  }, [failedPrintIds, queuePrint]);

  const toggleKitchenMode = (on: boolean) => {
    setKitchenMode(on);
    if (typeof window !== "undefined") {
      localStorage.setItem(KITCHEN_MODE_KEY, on ? "1" : "0");
    }
  };

  const handleExportOrders = useCallback(async () => {
    setExporting(true);
    setExportMessage(null);
    const range = {
      from: exportFrom.trim() || undefined,
      to: exportTo.trim() || undefined,
      payment: exportPayment,
    };
    try {
      if (orderInboxEnabled !== false) {
        const result = await downloadOrdersFromServer(range);
        if (result.ok) {
          setExportMessage(`${result.count} bestellingen gedownload.`);
          return;
        }
        if (result.reason === "unauthorized") {
          setExportMessage("Sessie verlopen — log opnieuw in met je PIN.");
          return;
        }
      }
      const count = downloadOrdersFromBrowser(orders, range);
      setExportMessage(
        orderInboxEnabled === false
          ? `${count} bestellingen (alleen orders in deze browser — koppel Redis voor volledige export).`
          : `${count} bestellingen (fallback: alleen orders in deze browser).`
      );
    } catch {
      setExportMessage("Export mislukt. Probeer opnieuw.");
    } finally {
      setExporting(false);
    }
  }, [exportFrom, exportTo, exportPayment, orderInboxEnabled, orders]);

  const handleConfirmClearOrders = useCallback(async () => {
    const pin = clearOrdersPin.trim();
    if (pin.length < 4) {
      setClearOrdersMessage("Voer je PIN in.");
      return;
    }
    setClearingOrders(true);
    setClearOrdersMessage(null);
    const pinOk = await verifyAdminPinRemote(pin);
    if (!pinOk) {
      setClearOrdersMessage("Onjuiste PIN.");
      setClearingOrders(false);
      return;
    }
    const result = await clearAllOrdersRemote(pin);
    if (!result.ok) {
      setClearOrdersMessage(
        result.reason === "unauthorized"
          ? "Sessie verlopen — log opnieuw in met je PIN."
          : result.reason === "inbox_unreachable"
            ? "Redis niet bereikbaar. Probeer opnieuw."
            : "Wissen mislukt. Probeer opnieuw."
      );
      setClearingOrders(false);
      return;
    }
    clearOrders();
    setClearOrdersOpen(false);
    setClearOrdersPin("");
    setClearOrdersMessage(
      result.inboxEnabled
        ? `${result.deleted} bestellingen gewist (server + dit scherm).`
        : "Lokale bestellingen gewist (Redis niet gekoppeld)."
    );
    setClearingOrders(false);
  }, [clearOrdersPin, clearOrders]);

  useEffect(() => {
    if (!mounted || !unlocked) return;
    document.body.classList.toggle("admin-kitchen-mode", kitchenMode);
    return () => {
      document.body.classList.remove("admin-kitchen-mode");
    };
  }, [kitchenMode, mounted, unlocked]);

  // End-of-day till reconciliation: sum today's confirmed sales (Europe/Brussels)
  // split by payment method. Pending (unpaid / not-yet-accepted) orders are
  // excluded so abandoned online checkouts don't inflate the card total.
  const displayOrders = useMemo(
    () => sanitizeOrdersForDisplay(orders),
    [orders]
  );

  const dayTotals = useMemo(() => {
    const todayKey = dateKeyInTimeZone(new Date());
    let card = 0;
    let cash = 0;
    let cardCount = 0;
    let cashCount = 0;
    for (const o of displayOrders) {
      if (o.status === "pending") continue;
      if (dateKeyInTimeZone(new Date(o.createdAt)) !== todayKey) continue;
      if (o.paymentMethod === "cash") {
        cash += o.total;
        cashCount += 1;
      } else {
        card += o.total;
        cardCount += 1;
      }
    }
    return {
      card,
      cash,
      total: card + cash,
      cardCount,
      cashCount,
      count: cardCount + cashCount,
    };
  }, [displayOrders]);

  if (!mounted || !unlocked) {
    return (
      <>
        <Header />
        <AdminPinGate
          title="Keukenbeheer"
          subtitle="Voer je PIN in om door te gaan"
          icon={
            <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-sage-500">
              <ChefHat size={28} className="text-white" />
            </div>
          }
          onUnlock={() => setUnlocked(true)}
          onUnlockGesture={() => {
            unlockKitchenAudio();
            void requestScreenWakeLock();
          }}
        />
      </>
    );
  }

  const filtered = kitchenMode
    ? displayOrders.filter((o) => o.status !== "delivered")
    : filter === "archive"
      ? displayOrders.filter((o) => o.status === "delivered")
      : displayOrders.filter((o) => o.status !== "delivered");

  const counts = {
    active: displayOrders.filter((o) => o.status !== "delivered").length,
    archive: displayOrders.filter((o) => o.status === "delivered").length,
  };

  const printOrder = printTargetId
    ? displayOrders.find((o) => o.id === printTargetId)
    : undefined;

  return (
    <div
      className={`min-h-screen bg-cream pb-24 ${kitchenMode ? "admin-kitchen-mode-page" : ""} ${
        alarmOrderId ? "kitchen-alarm-active" : ""
      }`}
    >
      {!kitchenMode && <Header />}

      {alarmOrderId && (
        <div
          className="kitchen-alarm-flash no-print fixed inset-0 z-[175]"
          aria-hidden
        />
      )}

      {!soundMuted && audioBlocked && (
        <div className="no-print sticky top-0 z-[150] border-b border-amber-300 bg-amber-100/95 px-4 py-2.5 shadow-sm backdrop-blur-sm safe-top">
          <button
            type="button"
            onClick={armKitchenAudio}
            className="mx-auto flex w-full max-w-4xl items-center justify-center gap-2 text-sm font-bold text-amber-950 sm:text-base"
          >
            <span aria-hidden>🔇</span>
            Tik om meldingsgeluid in te schakelen
          </button>
        </div>
      )}

      {alarmOrderId && (
        <div
          className="kitchen-alarm-banner no-print fixed left-0 right-0 top-0 z-[190] border-b-4 border-orange-500 px-4 py-3 shadow-lg safe-top"
          role="alert"
        >
          <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3 text-base font-extrabold text-orange-950 sm:text-lg">
              <span className="relative flex h-4 w-4 shrink-0">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-orange-600 opacity-75" />
                <span className="relative h-4 w-4 rounded-full bg-orange-600" />
              </span>
              <span aria-hidden className="text-2xl">
                🔔
              </span>
              <span className="truncate uppercase tracking-wide">
                Nieuw order — #{shortOrderCode(alarmOrderId)}
              </span>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={toggleMute}
                className="rounded-xl border-2 border-orange-700 bg-white px-4 py-2 text-sm font-bold text-orange-900 shadow-sm"
              >
                🔇 Geluid uit
              </button>
              <button
                type="button"
                onClick={acknowledgeAlarm}
                className="rounded-xl bg-orange-600 px-5 py-2 text-sm font-bold text-white shadow-md hover:bg-orange-700"
              >
                Bevestig gehoord
              </button>
            </div>
          </div>
        </div>
      )}

      {alarmOrderId && (
        <div
          className="no-print fixed bottom-0 left-0 right-0 z-[200] border-t-4 border-orange-500 bg-orange-100/95 shadow-[0_-4px_24px_rgba(0,0,0,0.15)] backdrop-blur-sm safe-bottom md:pr-0"
          role="alert"
        >
          <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
            <div className="flex min-w-0 items-center gap-2 text-sm font-bold text-orange-950">
              <Bell className="shrink-0 text-orange-700" size={20} />
              <span className="truncate">
                Wacht op bevestiging — #{shortOrderCode(alarmOrderId)}
              </span>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={acknowledgeAlarm}
                className="btn-primary rounded-xl bg-orange-600 px-4 py-2 text-sm hover:bg-orange-700"
              >
                Bevestig gehoord
              </button>
            </div>
          </div>
        </div>
      )}

      <main className={`mx-auto max-w-4xl px-4 py-8 sm:px-6 ${alarmOrderId ? "pt-24" : ""}`}>
        {!soundMuted && !audioEverArmed && !audioBlocked && (
          <button
            type="button"
            onClick={armKitchenAudio}
            className="no-print mb-4 flex w-full items-center justify-center gap-2 rounded-2xl border-2 border-amber-400 bg-amber-50 px-4 py-3.5 text-sm font-bold text-amber-900 shadow-sm transition hover:bg-amber-100 active:scale-[0.99]"
          >
            <span aria-hidden className="text-lg">
              🔔
            </span>
            <Bell size={18} className="animate-pulse text-amber-600" />
            Geluid aan — tik één keer om meldingen te activeren
          </button>
        )}

        {!soundMuted && audioEverArmed && !audioBlocked && (
          <div className="no-print mb-4 flex items-center justify-center gap-2 rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-2 text-sm font-semibold text-emerald-900">
            <span aria-hidden>🔔</span>
            Geluid aan — meldingen actief
          </div>
        )}
        {serverPrintEnabled && (
          <div
            className={`no-print mb-4 rounded-2xl border-2 px-4 py-3 shadow-sm ${
              serverPrintHealthy
                ? "border-emerald-300 bg-emerald-50"
                : "border-amber-300 bg-amber-50"
            }`}
          >
            <div
              className={`text-sm font-bold ${
                serverPrintHealthy ? "text-emerald-900" : "text-amber-950"
              }`}
            >
              Server Direct Print:{" "}
              {serverPrintHealthy
                ? "printer verbonden — geen certificaat nodig"
                : "nog niet verbonden — lokaal printen blijft actief"}
            </div>
            <p
              className={`mt-1 text-xs leading-relaxed ${
                serverPrintHealthy ? "text-emerald-800" : "text-amber-900"
              }`}
            >
              {sdpHint === "printer_never_polled" && (
                <>
                  De printer heeft de server nog nooit bereikt. Controleer in Web
                  Config: URL{" "}
                  <code className="rounded bg-white/70 px-1">
                    https://www.rollnbowl.be/api/print/poll
                  </code>
                  , ID = exact dezelfde waarde als Vercel{" "}
                  <code className="rounded bg-white/70 px-1">SERVER_DIRECT_PRINT_ID</code>
                  , Access Test = OK, internet op de printer.
                </>
              )}
              {sdpHint === "id_mismatch" && (
                <>
                  Printer bereikt de server, maar het <strong>ID klopt niet</strong>
                  {sdpLastPollSecAgo != null ? ` (laatste poging ${sdpLastPollSecAgo}s geleden)` : ""}
                  {sdpLastPollId ? (
                    <>
                      . Printer stuurde ID{" "}
                      <code className="rounded bg-white/70 px-1">{sdpLastPollId}</code>
                    </>
                  ) : null}
                  . Zet in Web Config → Server Direct Print → <strong>ID</strong>{" "}
                  exact gelijk aan Vercel{" "}
                  <code className="rounded bg-white/70 px-1">SERVER_DIRECT_PRINT_ID</code>{" "}
                  (niet het veld Name).
                </>
              )}
              {sdpHint === "printer_stale" && (
                <>
                  Laatste poll was{" "}
                  {sdpLastPollSecAgo != null ? `${sdpLastPollSecAgo}s` : "lang"} geleden.
                  Printer staat mogelijk uit of heeft geen internet — we printen
                  lokaal via ePOS tot hij weer pollt. Tip: Web Config → Server
                  Direct Print → <strong>Access Test</strong>, daarna Apply &amp;
                  Restart.
                </>
              )}
              {sdpHint === "printer_quiet" && (
                <>
                  Buiten de openingsuren pauzeert de server het printen via
                  Server Direct Print (bespaart serverkosten). Het hervat
                  automatisch 2 uur voor opening; tot dan printen we lokaal via
                  ePOS.
                </>
              )}
              {sdpHint === "ok" && (
                <>
                  Printer pollt elke paar seconden
                  {sdpLastPollSecAgo != null ? ` (laatst ${sdpLastPollSecAgo}s geleden)` : ""}
                  . Bonnen gaan via <strong>Server Direct Print</strong> (geen
                  lokaal ePOS — dat conflicteert met SDP).
                </>
              )}
              {sdpLastSetSuccess === false && sdpLastSetCode && (
                <span className="mt-1 block font-semibold text-rose-800">
                  Laatste SDP-fout van printer: {sdpLastSetCode}
                  {sdpLastSetCode === "EX_BADPORT"
                    ? " — zet Services → ePOS-Print op Enable, en zet lokale ePOS-druk UIT in Keuken-setup."
                    : sdpLastSetCode === "SchemaError"
                      ? " — print-XML werd afgewezen; probeer opnieuw na deploy (align/lang-fix)."
                      : sdpLastSetCode.toLowerCase().includes("not activated")
                        ? " — zet Services → ePOS-Print op Enable + Restart."
                        : ""}
                </span>
              )}
              {sdpLastSetSuccess === true && (
                <span className="mt-1 block text-emerald-800">
                  Laatste SDP-job: OK
                </span>
              )}
              {serverPrintEnabled && (
                <button
                  type="button"
                  className="mt-2 inline-flex items-center gap-1.5 rounded-xl border border-current/20 bg-white/70 px-3 py-1.5 text-xs font-semibold shadow-sm hover:bg-white"
                  onClick={() => {
                    const pin = getStoredAdminPin();
                    void fetch("/api/print/enqueue", {
                      method: "POST",
                      headers: {
                        "Content-Type": "application/json",
                        ...(pin ? { "x-admin-pin": pin } : {}),
                      },
                      credentials: "same-origin",
                      body: JSON.stringify({ test: true }),
                    }).then((r) => {
                      setPrintMessage(
                        r.ok
                          ? "SDP testbon in wachtrij — wacht ±5s, kijk of er een foutcode verschijnt"
                          : "SDP testbon mislukt"
                      );
                    });
                  }}
                >
                  <Printer size={14} />
                  SDP testbon
                </button>
              )}
              {sdpHint &&
                ![
                  "printer_never_polled",
                  "id_mismatch",
                  "printer_stale",
                  "printer_quiet",
                  "ok",
                ].includes(
                  sdpHint
                ) && (
                  <>Status: {sdpHint}. Lokale ePOS blijft beschikbaar als fallback.</>
                )}
              {sdpLastIdMatch === false && sdpHint !== "id_mismatch" && (
                <> ID-mismatch gedetecteerd — controleer het ID-veld.</>
              )}
            </p>
          </div>
        )}
        {printerCertBlocked && (
          <div className="no-print mb-4 rounded-2xl border-2 border-amber-400 bg-amber-50 px-4 py-4 shadow-sm">
            <div className="flex items-center gap-2 text-sm font-bold text-amber-950">
              <Printer size={18} className="text-amber-700" />
              Printer-certificaat geblokkeerd — bonnen printen niet
            </div>
            <p className="mt-2 text-xs leading-relaxed text-amber-900">
              Open de printer in deze browser, tik op{" "}
              <strong>Advanced → Proceed / Doorgaan</strong>, kom terug naar dit
              scherm — dan printen we automatisch opnieuw.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              {printerCertUrl && (
                <a
                  href={printerCertUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-xl border border-amber-400 bg-amber-600 px-4 py-2.5 text-xs font-bold text-white shadow-sm hover:bg-amber-700"
                >
                  1. Open printer ({printerCertUrl.replace(/^https?:\/\//, "").replace(/\/$/, "")})
                </a>
              )}
              <button
                type="button"
                onClick={retryAfterCertAccepted}
                className="inline-flex items-center gap-1.5 rounded-xl border border-amber-300 bg-white px-4 py-2.5 text-xs font-bold text-amber-950 shadow-sm hover:bg-amber-100"
              >
                2. Certificaat geaccepteerd — opnieuw printen
              </button>
            </div>
          </div>
        )}
        {failedPrintIds.length > 0 && !printerCertBlocked && (
          <div className="no-print mb-4 rounded-2xl border-2 border-rose-300 bg-rose-50 px-4 py-3 shadow-sm">
            <div className="flex items-center gap-2 text-sm font-bold text-rose-900">
              <Printer size={18} className="text-rose-600" />
              Bon NIET afgedrukt ({failedPrintIds.length}) — controleer de printer
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              {failedPrintIds.map((id) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => triggerKitchenPrint(id)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-rose-300 bg-white px-3 py-2 text-xs font-semibold text-rose-800 shadow-sm hover:bg-rose-100"
                >
                  <Printer size={14} />#{shortOrderCode(id)} opnieuw afdrukken
                </button>
              ))}
            </div>
            {printMessage && (
              <p className="mt-2 text-xs text-rose-700">{printMessage}</p>
            )}
          </div>
        )}
        <div className="no-print mb-6 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="font-display text-2xl font-bold text-neutral-800">
              Kitchen Terminal
            </h1>
            <p className="text-sm text-neutral-400">
              {orders.length} total order(s)
            </p>
            {orderInboxEnabled === false && (
              <p className="mt-2 max-w-xl rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-950">
                <strong>Telefoon → PC:</strong> bestellingen staan in localStorage per toestel. Koppel in Vercel
                <strong> Storage → Redis (Upstash) </strong>
                en zet env-variabelen, daarna komen bestellingen van elke telefoon hier binnen. Zie README / order inbox.
              </p>
            )}
            {orderInboxEnabled === true && (
              <p className="mt-1 text-xs font-medium text-emerald-800">
                {streamConnected
                  ? "Keuken-link actief — bestellingen en statuswijzigingen verschijnen binnen enkele seconden op alle toestellen."
                  : "Verbinding met de keuken-inbox wordt opgezet…"}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {!kitchenMode && (
              <Link
                href="/admin/inventory"
                className="btn-secondary text-sm"
                title="Beheer voorraad en product-beschikbaarheid"
              >
                <Boxes size={15} />
                Voorraadbeheer
              </Link>
            )}
            <div
              className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs shadow-sm ${
                streamConnected
                  ? "border-emerald-200 bg-white"
                  : "border-neutral-200 bg-neutral-50"
              }`}
              title={
                streamConnected
                  ? "Keuken-inbox actief — vernieuwt om de ~11s (sneller bij wachtende orders)"
                  : "Verbinding wordt opgezet…"
              }
            >
              <span className="relative flex h-2.5 w-2.5">
                {streamConnected && (
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                )}
                <span
                  className={`relative inline-flex h-2.5 w-2.5 rounded-full ${
                    streamConnected ? "bg-emerald-500" : "bg-neutral-400"
                  }`}
                />
              </span>
              <Radio
                size={14}
                className={streamConnected ? "text-emerald-600" : "text-neutral-500"}
              />
              <span
                className={`font-semibold ${
                  streamConnected ? "text-emerald-800" : "text-neutral-600"
                }`}
              >
                {streamConnected
                  ? "Kitchen link · live"
                  : "Kitchen link · connecting…"}
              </span>
            </div>
            {!kitchenMode && (
              <div className="text-xs text-neutral-500">
                Last checked:{" "}
                <span className="font-mono font-medium text-neutral-700">
                  {formatCheckedTime(lastChecked)}
                </span>
              </div>
            )}
          </div>
        </div>

        {!kitchenMode && (
          <div className="no-print mb-6 rounded-2xl border border-neutral-200 bg-white p-4 shadow-sm sm:p-5">
            <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="flex items-center gap-2 text-sm font-bold text-neutral-800">
                  <Download size={16} className="text-sage-600" />
                  Export voor boekhouding
                </h2>
                <p className="mt-1 max-w-xl text-xs leading-relaxed text-neutral-500">
                  Download alle bestellingen als CSV (Excel). Semicolon-gescheiden, UTF-8.
                  {orderInboxEnabled
                    ? " Data komt uit de server (tot ca. 5000 recente orders)."
                    : " Redis niet gekoppeld — export bevat alleen orders zichtbaar in deze browser."}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleExportOrders()}
                disabled={
                  exporting || (orders.length === 0 && orderInboxEnabled !== true)
                }
                className="btn-secondary shrink-0 text-sm disabled:opacity-50"
              >
                {exporting ? (
                  "Bezig…"
                ) : (
                  <>
                    <Download size={15} />
                    Download CSV
                  </>
                )}
              </button>
            </div>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
              <div className="flex-1">
                <label className="mb-1 block text-xs font-medium text-neutral-600">
                  Betaling
                </label>
                <select
                  value={exportPayment}
                  onChange={(e) =>
                    setExportPayment(e.target.value as "all" | "online" | "cash")
                  }
                  className="input-field text-sm"
                >
                  <option value="all">Alle betalingen</option>
                  <option value="online">Alleen kaart (online)</option>
                  <option value="cash">Alleen contant</option>
                </select>
              </div>
              <div className="flex-1">
                <label className="mb-1 block text-xs font-medium text-neutral-600">
                  Van (optioneel)
                </label>
                <input
                  type="date"
                  value={exportFrom}
                  onChange={(e) => setExportFrom(e.target.value)}
                  className="input-field text-sm"
                />
              </div>
              <div className="flex-1">
                <label className="mb-1 block text-xs font-medium text-neutral-600">
                  Tot (optioneel)
                </label>
                <input
                  type="date"
                  value={exportTo}
                  onChange={(e) => setExportTo(e.target.value)}
                  className="input-field text-sm"
                />
              </div>
            </div>
            {exportMessage && (
              <p className="mt-3 text-xs font-medium text-sage-700">{exportMessage}</p>
            )}
          </div>
        )}

        {!kitchenMode && (
          <div className="no-print mb-6 rounded-2xl border border-red-200 bg-red-50/50 p-4 shadow-sm sm:p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="flex items-center gap-2 text-sm font-bold text-red-900">
                  <Trash2 size={16} />
                  Alle bestellingen wissen
                </h2>
                <p className="mt-1 max-w-xl text-xs leading-relaxed text-red-800/80">
                  Verwijdert alle orders uit Redis en op dit scherm. Handig vóór je opent.
                  Dit kan niet ongedaan worden gemaakt — exporteer eerst een CSV als je een
                  back-up wilt.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setClearOrdersOpen(true);
                  setClearOrdersPin("");
                  setClearOrdersMessage(null);
                }}
                disabled={orders.length === 0 && orderInboxEnabled !== true}
                className="shrink-0 rounded-xl2 border border-red-300 bg-white px-4 py-2 text-sm font-semibold text-red-700 transition-colors hover:bg-red-50 disabled:opacity-50"
              >
                <Trash2 size={15} className="mr-1.5 inline" />
                Wissen…
              </button>
            </div>
            {clearOrdersMessage && (
              <p className="mt-3 text-xs font-medium text-red-800">{clearOrdersMessage}</p>
            )}
          </div>
        )}

        {clearOrdersOpen &&
          mounted &&
          createPortal(
            <div
              className="fixed inset-0 z-[200] flex items-center justify-center bg-black/50 p-4"
              role="dialog"
              aria-modal="true"
              aria-labelledby="clear-orders-title"
            >
              <div className="w-full max-w-md rounded-2xl border border-red-200 bg-white p-5 shadow-xl">
                <h3
                  id="clear-orders-title"
                  className="flex items-center gap-2 text-base font-bold text-red-900"
                >
                  <Trash2 size={18} />
                  Alle bestellingen wissen?
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-neutral-600">
                  Alle bestellingen worden permanent verwijderd uit de server en dit scherm.
                  Voer je keuken-PIN in om te bevestigen.
                </p>
                <label className="mt-4 block text-xs font-medium text-neutral-600">
                  PIN
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  value={clearOrdersPin}
                  onChange={(e) =>
                    setClearOrdersPin(e.target.value.replace(/\D/g, "").slice(0, 8))
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleConfirmClearOrders();
                  }}
                  className="input-field mt-1 tabular-nums"
                  placeholder="••••"
                  autoFocus
                />
                {clearOrdersMessage && clearOrdersOpen && (
                  <p className="mt-2 text-xs font-medium text-red-600">{clearOrdersMessage}</p>
                )}
                <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      setClearOrdersOpen(false);
                      setClearOrdersPin("");
                      setClearOrdersMessage(null);
                    }}
                    disabled={clearingOrders}
                    className="btn-secondary text-sm"
                  >
                    Annuleren
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleConfirmClearOrders()}
                    disabled={clearingOrders || clearOrdersPin.length < 4}
                    className="rounded-xl2 bg-red-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                  >
                    {clearingOrders ? "Bezig…" : "Definitief wissen"}
                  </button>
                </div>
              </div>
            </div>,
            document.body
          )}

        {setupVisible && !kitchenMode && (
          <div className="no-print mb-6 rounded-2xl border border-sage-200 bg-sage-50/80 p-4 shadow-sm sm:p-5">
            <div className="mb-3 flex items-start justify-between gap-3">
              <div className="flex items-center gap-2">
                <ListChecks size={20} className="shrink-0 text-sage-700" />
                <h2 className="text-sm font-bold text-neutral-800">Keuken-setup (eenmalig)</h2>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSetupVisible(false);
                  localStorage.setItem(KITCHEN_SETUP_DISMISSED_KEY, "1");
                }}
                className="rounded-lg p-1 text-neutral-400 hover:bg-white hover:text-neutral-600"
                title="Sluiten"
              >
                <X size={16} />
              </button>
            </div>
            <ol className="list-decimal space-y-2 pl-5 text-xs leading-relaxed text-neutral-700 sm:text-sm">
              <li>
                Open <strong>www.rollnbowl.be/admin</strong> op de keuken-tablet — laat dit tabblad open staan.
              </li>
              <li>
                Voer de PIN in (staat in Vercel → <strong>Environment Variables → ADMIN_PIN</strong>).
              </li>
              <li>
                Controleer de groene badge <strong>«Kitchen link · live»</strong> hierboven.
              </li>
              <li>
                Klik <strong>Test geluid</strong> — zorg dat <strong>Dempen</strong> uit staat.
              </li>
              <li>
                Printer: Wi‑Fi Epson → <strong>ePOS</strong> hieronder (IP + testbon). Geen AirPrint.
              </li>
              <li>
                Bij elk nieuw order: <strong>Accepteren &amp; afdrukken</strong> (of alleen <strong>Bevestig gehoord</strong>).
              </li>
            </ol>
            <EposPrinterSettings />
          </div>
        )}

        {printMessage && !printerCertBlocked && (
          <div className="no-print mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800">
            {printMessage}
          </div>
        )}

        <div className="no-print mb-6 flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-neutral-200 bg-white p-4 shadow-sm">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <UtensilsCrossed size={20} className="shrink-0 text-wood-600" />
            <div className="min-w-0">
              <p className="text-sm font-bold text-neutral-800">Kitchen mode</p>
              <p className="text-xs text-neutral-500">
                {kitchenMode ? (
                  <>
                    <strong>Actief</strong> — compacte weergave: alleen actieve orders, geen filters
                    of setup. Ideaal voor de keuken-tablet.
                  </>
                ) : (
                  <>
                    <strong>Meldingsgeluid</strong> (luid 3× piep, herhaalt elke 2,5 s).{" "}
                    <strong>Accepteren</strong> of <strong>Sluiten</strong> stopt het alarm en
                    verplaatst het order naar het archief.
                  </>
                )}
              </p>
            </div>
          </div>
          <div className="flex flex-col items-stretch gap-2 sm:items-end">
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={toggleMute}
                className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold shadow-sm ${
                  soundMuted
                    ? "border-neutral-200 bg-neutral-100 text-neutral-600"
                    : "border-emerald-300 bg-emerald-50 text-emerald-900"
                }`}
              >
                {soundMuted ? <BellOff size={15} /> : <Bell size={15} />}
                {soundMuted ? "🔇 Geluid aan" : "🔔 Geluid uit"}
              </button>
              <button
                type="button"
                onClick={() => playTestKitchenAlarm()}
                disabled={soundMuted}
                className="inline-flex items-center gap-1.5 rounded-xl border border-sage-200 bg-white px-3 py-2 text-xs font-semibold text-sage-800 shadow-sm disabled:opacity-40"
                title="Test de alarmtoon (na interactie geeft de browser vaak toestemming)"
              >
                <Volume2 size={15} />
                Test geluid
              </button>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-neutral-600">Kitchen mode</span>
              <button
                type="button"
                role="switch"
                aria-checked={kitchenMode}
                aria-label="Kitchen mode aan of uit"
                onClick={() => toggleKitchenMode(!kitchenMode)}
                className={`relative h-9 w-14 shrink-0 rounded-full transition-colors ${
                  kitchenMode ? "bg-sage-500" : "bg-neutral-300"
                }`}
              >
                <span
                  className={`absolute top-1 left-1 h-7 w-7 rounded-full bg-white shadow transition-transform ${
                    kitchenMode ? "translate-x-5" : "translate-x-0"
                  }`}
                />
              </button>
            </div>
          </div>
        </div>

        {!kitchenMode && (
        <>
        <div className="no-print mb-6 flex flex-wrap items-center justify-between gap-4">
          <div className="flex gap-2">
            <button
              onClick={() => window.print()}
              className="btn-secondary text-sm"
            >
              <Printer size={15} />
              Print view
            </button>
            <button
              onClick={() => {
                setLastChecked(new Date());
                rehydrateStore();
              }}
              className="btn-ghost text-neutral-400"
            >
              <RefreshCw size={15} />
            </button>
          </div>
        </div>

        <div className="no-print mb-6 flex flex-wrap gap-2">
          {(
            [
              { id: "active" as const, label: "Actief" },
              { id: "archive" as const, label: "Archief" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              onClick={() => setFilter(tab.id)}
              className={`rounded-xl px-4 py-2 text-sm font-semibold transition ${
                filter === tab.id
                  ? "bg-sage-500 text-white"
                  : "bg-white text-neutral-500 shadow-sm hover:bg-neutral-50"
              }`}
            >
              {tab.label} ({counts[tab.id]})
            </button>
          ))}
        </div>

        <div className="no-print mb-6 rounded-2xl border border-neutral-200 bg-white p-4 shadow-sm">
          <div className="mb-3 flex items-center gap-2">
            <Wallet size={16} className="text-sage-600" />
            <h2 className="text-sm font-bold text-neutral-800">Dagtotaal</h2>
            <span className="text-xs text-neutral-400">
              — einde van de dag
            </span>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-sky-100 bg-sky-50 px-4 py-3">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-sky-700">
                <CreditCard size={14} />
                Kaart (online)
              </div>
              <div className="mt-1 text-2xl font-bold text-sky-900">
                €{dayTotals.card.toFixed(2)}
              </div>
              <div className="text-[11px] text-sky-600">
                {dayTotals.cardCount} order(s)
              </div>
            </div>
            <div className="rounded-xl border border-emerald-100 bg-emerald-50 px-4 py-3">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-700">
                <Banknote size={14} />
                Contant
              </div>
              <div className="mt-1 text-2xl font-bold text-emerald-900">
                €{dayTotals.cash.toFixed(2)}
              </div>
              <div className="text-[11px] text-emerald-600">
                {dayTotals.cashCount} order(s)
              </div>
            </div>
            <div className="rounded-xl border border-neutral-200 bg-neutral-50 px-4 py-3">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-neutral-600">
                <Euro size={14} />
                Totaal
              </div>
              <div className="mt-1 text-2xl font-bold text-neutral-900">
                €{dayTotals.total.toFixed(2)}
              </div>
              <div className="text-[11px] text-neutral-500">
                {dayTotals.count} order(s)
              </div>
            </div>
          </div>
          <p className="mt-2 text-[11px] text-neutral-400">
            Betaalde en geaccepteerde orders van vandaag (Europe/Brussels).
            Openstaande (pending) orders tellen niet mee.
          </p>
        </div>
        </>
        )}

        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-20 text-center">
            <div className="mb-3 text-5xl">📋</div>
            <h3 className="font-semibold text-neutral-700">
              {kitchenMode
                ? "Geen actieve orders"
                : filter === "archive"
                  ? "Geen orders in het archief"
                  : "Geen actieve orders"}
            </h3>
            <p className="mt-1 text-sm text-neutral-400">
              {kitchenMode
                ? "Afgeronde orders staan in het archief (kitchen mode uit)."
                : filter === "archive"
                  ? "Afgeronde orders verschijnen hier na Accepteren of Sluiten."
                  : "Nieuwe bestellingen verschijnen hier automatisch."}
            </p>
          </div>
        ) : (
          <div className="space-y-5">
            {filtered.map((order) => (
              <OrderCard
                key={order.id}
                order={order}
                isAlarmTarget={order.id === alarmOrderId}
                onComplete={handleCompleteOrder}
                onPrintReceipt={triggerKitchenPrint}
                onDelete={handleDeleteOrder}
              />
            ))}
          </div>
        )}
      </main>

      {typeof document !== "undefined" &&
        printOrder &&
        createPortal(<KitchenReceipt80 order={printOrder} />, document.body)}
    </div>
  );
}
