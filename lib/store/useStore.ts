"use client";

import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type {
  CartItem,
  CustomerInfo,
  Order,
  OrderLightspeedMeta,
  OrderStatus,
  ZipCodeConfig,
  PaymentMethod,
  OrderType,
  FulfillmentTime,
} from "@/lib/types";
import type { Locale } from "@/lib/i18n/index";
import { isNewCustomerByPhone } from "@/lib/customerIdentity";
import { patchOrderRemote } from "@/lib/orders/client";
import { generateOrderId } from "@/lib/orderId";
import { isRenderableOrder } from "@/lib/orders/orderGuards";

function tsOf(o: Order | undefined | null): number {
  if (!o) return 0;
  if (o.updatedAt) {
    const t = Date.parse(o.updatedAt);
    if (Number.isFinite(t)) return t;
  }
  const c = Date.parse(o.createdAt);
  return Number.isFinite(c) ? c : 0;
}

/**
 * Merge a server copy onto a local copy without losing in-flight optimistic
 * updates. Returns the same `local` reference when nothing changes so React
 * skips re-rendering listeners that haven't actually changed.
 *
 * Rule: whichever side has the later `updatedAt` wins on the mutable fields
 * (status / lightspeed / kitchenPrinted). `version` is just kept in sync as
 * a write-ordering hint for the SSE loop.
 */
function mergeOrderRecord(local: Order, server: Order): Order {
  const localTs = tsOf(local);
  const serverTs = tsOf(server);

  if (localTs > serverTs) return local;

  const terminalStatus =
    local.status === "delivered" || server.status === "delivered"
      ? "delivered"
      : server.status;

  const next: Order = {
    ...local,
    status: terminalStatus,
    ...(server.lightspeed !== undefined ? { lightspeed: server.lightspeed } : {}),
    ...(server.kitchenPrinted !== undefined
      ? { kitchenPrinted: server.kitchenPrinted }
      : {}),
    ...(server.prepMinutes !== undefined
      ? { prepMinutes: server.prepMinutes }
      : {}),
    ...(server.expectedReadyAt !== undefined
      ? { expectedReadyAt: server.expectedReadyAt }
      : {}),
    version: Math.max(local.version ?? 0, server.version ?? 0),
    updatedAt: server.updatedAt ?? local.updatedAt,
  };

  if (
    next.status === local.status &&
    next.lightspeed === local.lightspeed &&
    next.kitchenPrinted === local.kitchenPrinted &&
    next.prepMinutes === local.prepMinutes &&
    next.expectedReadyAt === local.expectedReadyAt &&
    next.version === local.version &&
    next.updatedAt === local.updatedAt
  ) {
    return local;
  }
  return next;
}

interface AppState {
  // Delivery zone session
  zipCode: string | null;
  zipCodeConfig: ZipCodeConfig | null;
  deliveryAddress: string | null;
  /** Chosen on landing; drives menu access and cart default order type. */
  sessionOrderType: OrderType;

  // Cart
  cart: CartItem[];

  // Orders (persisted for admin view)
  orders: Order[];

  // UI locale
  locale: Locale;

  // Transient: timestamp of last addToCart (not persisted, drives upsell panel)
  lastAddedAt: number;

  /** Order IDs that have been auto-printed on the kitchen terminal (persisted) */
  kitchenPrintedOrderIds: string[];

  // Actions
  setZipCode: (code: string, config: ZipCodeConfig, address: string) => void;
  clearZipCode: () => void;
  setSessionOrderType: (orderType: OrderType) => void;
  startTakeawaySession: () => void;

  addToCart: (item: Omit<CartItem, "cartId">) => void;
  removeFromCart: (cartId: string) => void;
  updateQuantity: (cartId: string, quantity: number) => void;
  updateNote: (cartId: string, note: string) => void;
  clearCart: () => void;

  placeOrder: (args: {
    customerInfo: CustomerInfo;
    generalNote: string;
    paymentMethod: PaymentMethod;
    cashDenomination?: number;
    orderType: OrderType;
    fulfillmentTime: FulfillmentTime;
    orderId?: string;
    stripePaymentIntentId?: string;
    status?: OrderStatus;
    /** Use when cart was cleared before placing (e.g. Stripe redirect return). */
    items?: CartItem[];
  }) => Order;
  updateOrderStatus: (orderId: string, status: OrderStatus) => void;
  /**
   * Accept a new order: set status to `preparing` and record the kitchen's
   * chosen prep time (minutes), which drives the expected ready/delivery time.
   */
  acceptOrderWithPrep: (orderId: string, prepMinutes: number) => void;
  /** Accept a scheduled order using the customer's chosen time slot. */
  acceptScheduledOrder: (orderId: string) => void;
  /** Accept/close in one step: archive immediately with optional prep timing. */
  completeKitchenOrder: (
    orderId: string,
    options?: { prepMinutes?: number }
  ) => void;
  markKitchenPrinted: (orderId: string) => void;
  setOrderLightspeed: (orderId: string, meta: OrderLightspeedMeta) => void;
  /** Merge an order from the server inbox (e.g. phone) into this browser — idempotent. */
  mergeOrderFromInbox: (order: Order) => void;

  /**
   * Apply a snapshot of orders from the server (initial fetch / SSE snapshot).
   * When `opts.prune` is set (i.e. the server inbox is authoritative), orders
   * the server no longer has are removed locally so deletes/clears propagate
   * across devices — while never dropping orders not yet acknowledged by the
   * server or older than the snapshot window.
   */
  applyOrdersSnapshot: (
    orders: Order[],
    opts?: { prune?: boolean; complete?: boolean }
  ) => void;

  /** Wipe the local order board (e.g. after server-side clear). */
  clearOrders: () => void;

  /** Remove a single order from the local board (e.g. after server-side delete). */
  removeOrder: (orderId: string) => void;

  setLocale: (locale: Locale) => void;
}

export const useStore = create<AppState>()(
  persist(
    (set, get) => ({
      zipCode: null,
      zipCodeConfig: null,
      deliveryAddress: null,
      sessionOrderType: "delivery",
      cart: [],
      orders: [],
      locale: "nl",
      lastAddedAt: 0,
      kitchenPrintedOrderIds: [],

      setZipCode: (code, config, address) =>
        set({
          zipCode: code,
          zipCodeConfig: config,
          deliveryAddress: address,
          sessionOrderType: "delivery",
        }),

      clearZipCode: () =>
        set({ zipCode: null, zipCodeConfig: null, deliveryAddress: null }),

      setSessionOrderType: (orderType) => set({ sessionOrderType: orderType }),

      startTakeawaySession: () =>
        set({
          sessionOrderType: "takeaway",
          zipCode: null,
          zipCodeConfig: null,
          deliveryAddress: null,
        }),

      addToCart: (item) =>
        set((state) => ({
          cart: [...state.cart, { ...item, cartId: generateOrderId() }],
          lastAddedAt: Date.now(),
        })),

      removeFromCart: (cartId) =>
        set((state) => ({
          cart: state.cart.filter((i) => i.cartId !== cartId),
        })),

      updateQuantity: (cartId, quantity) =>
        set((state) => ({
          cart:
            quantity <= 0
              ? state.cart.filter((i) => i.cartId !== cartId)
              : state.cart.map((i) =>
                  i.cartId === cartId ? { ...i, quantity } : i
                ),
        })),

      updateNote: (cartId, note) =>
        set((state) => ({
          cart: state.cart.map((i) =>
            i.cartId === cartId ? { ...i, note } : i
          ),
        })),

      clearCart: () => set({ cart: [] }),

      placeOrder: ({
        customerInfo,
        generalNote,
        paymentMethod,
        cashDenomination,
        orderType,
        fulfillmentTime,
        orderId: orderIdArg,
        stripePaymentIntentId,
        status: statusArg,
        items: itemsArg,
      }) => {
        const state = get();
        // Idempotent: double-submit with the same id must not create a second local order.
        if (orderIdArg) {
          const existing = state.orders.find((o) => o.id === orderIdArg);
          if (existing) return existing;
        }
        const lineItems = itemsArg ?? state.cart;
        const subtotal = lineItems.reduce(
          (sum, item) => sum + item.price * item.quantity,
          0
        );
        // Takeaway skips the delivery fee entirely.
        const deliveryFee =
          orderType === "takeaway" ? 0 : state.zipCodeConfig?.deliveryFee ?? 0;
        const isFirstTimeCustomer = isNewCustomerByPhone(
          state.orders,
          customerInfo.phone,
        );
        const order: Order = {
          id: orderIdArg ?? generateOrderId(),
          items: lineItems,
          subtotal,
          deliveryFee,
          total: subtotal + deliveryFee,
          customerInfo,
          generalNote,
          paymentMethod,
          ...(paymentMethod === "cash" && cashDenomination !== undefined
            ? { cashDenomination }
            : {}),
          ...(stripePaymentIntentId ? { stripePaymentIntentId } : {}),
          orderType,
          fulfillmentTime,
          status: statusArg ?? "pending",
          createdAt: new Date().toISOString(),
          isFirstTimeCustomer,
        };
        set((s) => ({ orders: [order, ...s.orders], cart: [] }));
        return order;
      },

      updateOrderStatus: (orderId, status) => {
        set((state) => ({
          orders: state.orders.map((o) =>
            o.id === orderId
              ? { ...o, status, updatedAt: new Date().toISOString() }
              : o
          ),
        }));
        // Optimistic UI; server PATCH propagates to other devices via SSE.
        // 503/404 simply means we're running offline — the local copy stays.
        void patchOrderRemote(orderId, { status });
      },

      acceptOrderWithPrep: (orderId, prepMinutes) => {
        const order = get().orders.find((o) => o.id === orderId);
        const minutes = Math.max(0, Math.min(180, Math.round(prepMinutes)));
        const baseMs = order?.createdAt
          ? Date.parse(order.createdAt)
          : Date.now();
        const expectedReadyAt = new Date(
          baseMs + minutes * 60_000
        ).toISOString();
        set((state) => ({
          orders: state.orders.map((o) =>
            o.id === orderId
              ? {
                  ...o,
                  status: "preparing",
                  prepMinutes: minutes,
                  expectedReadyAt,
                  updatedAt: new Date().toISOString(),
                }
              : o
          ),
        }));
        void patchOrderRemote(orderId, {
          status: "preparing",
          prepMinutes: minutes,
          expectedReadyAt,
        });
      },

      acceptScheduledOrder: (orderId) => {
        const order = get().orders.find((o) => o.id === orderId);
        if (
          !order?.fulfillmentTime ||
          order.fulfillmentTime.mode !== "scheduled"
        ) {
          return;
        }
        const expectedReadyAt = order.fulfillmentTime.scheduledFor;
        set((state) => ({
          orders: state.orders.map((o) =>
            o.id === orderId
              ? {
                  ...o,
                  status: "preparing",
                  expectedReadyAt,
                  prepMinutes: undefined,
                  updatedAt: new Date().toISOString(),
                }
              : o
          ),
        }));
        void patchOrderRemote(orderId, {
          status: "preparing",
          expectedReadyAt,
        });
      },

      completeKitchenOrder: (orderId, options) => {
        const order = get().orders.find((o) => o.id === orderId);
        if (!order) return;

        let prepMinutes: number | undefined;
        let expectedReadyAt: string | undefined;

        if (order.fulfillmentTime?.mode === "scheduled") {
          expectedReadyAt = order.fulfillmentTime.scheduledFor;
        } else if (options?.prepMinutes !== undefined) {
          prepMinutes = Math.max(0, Math.min(180, Math.round(options.prepMinutes)));
          const baseMs = Date.parse(order.createdAt);
          expectedReadyAt = new Date(
            (Number.isNaN(baseMs) ? Date.now() : baseMs) + prepMinutes * 60_000
          ).toISOString();
        } else if (order.expectedReadyAt) {
          expectedReadyAt = order.expectedReadyAt;
          prepMinutes = order.prepMinutes;
        }

        const now = new Date().toISOString();
        set((state) => ({
          orders: state.orders.map((o) =>
            o.id === orderId
              ? {
                  ...o,
                  status: "delivered",
                  ...(prepMinutes !== undefined ? { prepMinutes } : {}),
                  ...(expectedReadyAt ? { expectedReadyAt } : {}),
                  updatedAt: now,
                }
              : o
          ),
        }));

        void patchOrderRemote(orderId, {
          status: "delivered",
          ...(prepMinutes !== undefined ? { prepMinutes } : {}),
          ...(expectedReadyAt ? { expectedReadyAt } : {}),
        });
      },

      markKitchenPrinted: (orderId) => {
        set((state) => ({
          kitchenPrintedOrderIds: state.kitchenPrintedOrderIds.includes(orderId)
            ? state.kitchenPrintedOrderIds
            : [...state.kitchenPrintedOrderIds, orderId],
          orders: state.orders.map((o) =>
            o.id === orderId
              ? { ...o, kitchenPrinted: true, updatedAt: new Date().toISOString() }
              : o
          ),
        }));
        void patchOrderRemote(orderId, { kitchenPrinted: true });
      },

      setOrderLightspeed: (orderId, meta) => {
        set((state) => ({
          orders: state.orders.map((o) =>
            o.id === orderId
              ? { ...o, lightspeed: meta, updatedAt: new Date().toISOString() }
              : o
          ),
        }));
      },

      /**
       * Merge a server snapshot into the local store. Server-version wins
       * for status / lightspeed / kitchenPrinted (so admin actions made on
       * one device propagate to the others), but we never regress local
       * changes that haven't been ACK'd yet — concretely we keep the local
       * copy when the local `version` is higher, and we always keep the
       * local optimistic status until the server's `updatedAt` overtakes
       * the local `updatedAt`.
       */
      mergeOrderFromInbox: (order) =>
        set((state) => {
          const idx = state.orders.findIndex((o) => o.id === order.id);
          if (idx < 0) {
            return { orders: [order, ...state.orders] };
          }
          const local = state.orders[idx];
          const merged = mergeOrderRecord(local, order);
          if (merged === local) return state;
          const next = [...state.orders];
          next[idx] = merged;
          return { orders: next };
        }),

      applyOrdersSnapshot: (incoming, opts) =>
        set((state) => {
          const safeIncoming = incoming.filter(isRenderableOrder);
          const prune = opts?.prune ?? false;
          const complete = opts?.complete ?? false;
          let changed = false;
          const byId = new Map<string, Order>();
          for (const o of state.orders) byId.set(o.id, o);

          const incomingIds = new Set(safeIncoming.map((o) => o.id));
          for (const remote of safeIncoming) {
            const local = byId.get(remote.id);
            if (!local) {
              byId.set(remote.id, remote);
              changed = true;
              continue;
            }
            const merged = mergeOrderRecord(local, remote);
            if (merged !== local) {
              byId.set(remote.id, merged);
              changed = true;
            }
          }

          if (prune) {
            // The snapshot is the authoritative set of the server's most-recent
            // orders. Drop locally-held orders the server no longer has (deleted
            // or cleared on another device), but keep orders not yet
            // acknowledged by the server (no `version`) so a just-placed order
            // is never wiped before it syncs.
            //
            // When the server truncated the snapshot at its read cap we can only
            // judge ids inside the returned time range; anything older is out of
            // range rather than deleted. A complete snapshot has no such blind
            // spot — without that distinction, deleting the oldest order on the
            // board never propagated to the other devices, because it sits just
            // below the oldest id the snapshot still contains.
            let oldestIncomingMs = Infinity;
            for (const o of safeIncoming) {
              const t = new Date(o.createdAt).getTime();
              if (Number.isFinite(t) && t < oldestIncomingMs) oldestIncomingMs = t;
            }
            for (const [id, o] of byId) {
              if (incomingIds.has(id)) continue;
              if (o.version === undefined) continue;
              const t = new Date(o.createdAt).getTime();
              const withinWindow =
                complete || safeIncoming.length === 0 || !Number.isFinite(oldestIncomingMs)
                  ? true
                  : t >= oldestIncomingMs;
              if (withinWindow) {
                byId.delete(id);
                changed = true;
              }
            }
          }

          if (!changed) return state;
          const orders = [...byId.values()].sort(
            (a, b) =>
              new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
          );
          return { orders };
        }),

      clearOrders: () => set({ orders: [], kitchenPrintedOrderIds: [] }),

      removeOrder: (orderId) =>
        set((state) => ({
          orders: state.orders.filter((o) => o.id !== orderId),
          kitchenPrintedOrderIds: state.kitchenPrintedOrderIds.filter(
            (id) => id !== orderId
          ),
        })),

      setLocale: (locale) => set({ locale }),
    }),
    {
      name: "roll-bowl-store",
      version: 7,
      migrate: (persistedState, version) => {
        let p = persistedState as Partial<AppState> | null;
        if (version < 7) {
          p = {
            ...p,
            sessionOrderType: p?.sessionOrderType ?? "delivery",
          };
        }
        if (version < 2 && p?.orders) {
          p = {
            ...p,
            orders: p.orders.map((o) =>
              (o as { status: string }).status === "pending"
                ? ({ ...o, status: "paid" } as Order)
                : o
            ),
          };
        }
        // v4: backfill orderType / fulfillmentTime on legacy orders so the
        // admin/receipt UIs can render them without null-checks everywhere.
        if (version < 4 && p?.orders) {
          p = {
            ...p,
            orders: p.orders.map((raw) => {
              const legacy = raw as Partial<Order> & Order;
              return {
                ...legacy,
                orderType: legacy.orderType ?? "delivery",
                fulfillmentTime: legacy.fulfillmentTime ?? { mode: "asap" },
              } as Order;
            }),
          };
        }
        if (version < 5 && p?.orders) {
          p = {
            ...p,
            orders: p.orders.map((o) => o as Order),
          };
        }
        if (version < 6 && p?.orders) {
          p = {
            ...p,
            orders: p.orders.map((raw) => {
              const o = raw as Order;
              return {
                ...o,
                isFirstTimeCustomer: o.isFirstTimeCustomer ?? false,
              };
            }),
          };
        }
        return p as Partial<AppState>;
      },
      merge: (persistedState, currentState) => {
        const p = (persistedState || {}) as Partial<AppState>;
        const pOrders = p.orders ?? [];
        const cOrders = currentState.orders;
        // Union by id; current wins (avoids a stale rehydrate wiping a just-placed order).
        const byId = new Map<string, Order>();
        for (const o of pOrders) {
          if (isRenderableOrder(o)) byId.set(o.id, o);
        }
        for (const o of cOrders) byId.set(o.id, o);
        const orders = [...byId.values()].sort(
          (a, b) =>
            new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        );
        const hasNewerOrder = cOrders.some(
          (c) => !pOrders.some((po) => po.id === c.id)
        );
        // After checkout the cart is cleared in memory; old localStorage can still
        // hold pre-checkout cart — do not restore that over an empty post-checkout cart.
        const cart =
          hasNewerOrder && currentState.cart.length === 0
            ? currentState.cart
            : p.cart !== undefined
              ? p.cart
              : currentState.cart;
        return {
          ...currentState,
          ...p,
          cart,
          orders,
          kitchenPrintedOrderIds: Array.isArray(p.kitchenPrintedOrderIds)
            ? p.kitchenPrintedOrderIds
            : currentState.kitchenPrintedOrderIds,
        };
      },
      storage: createJSONStorage(() =>
        typeof window !== "undefined" ? localStorage : sessionStorage
      ),
      skipHydration: true,
      // lastAddedAt is transient — do not persist it
      partialize: (state) => ({
        zipCode: state.zipCode,
        zipCodeConfig: state.zipCodeConfig,
        deliveryAddress: state.deliveryAddress,
        sessionOrderType: state.sessionOrderType,
        cart: state.cart,
        orders: state.orders,
        locale: state.locale,
        kitchenPrintedOrderIds: state.kitchenPrintedOrderIds,
      }),
    }
  )
);
