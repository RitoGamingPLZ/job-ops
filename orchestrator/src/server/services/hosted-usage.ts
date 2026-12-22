import { randomUUID } from "node:crypto";
import { badRequest, notFound, unprocessableEntity } from "@infra/errors";
import { getJobOpsAppConfig } from "@server/config/app-mode";
import { db, schema } from "@server/db";
import { getPrivateDataScope } from "@server/tenancy/private-scope";
import {
  type AccountEntitlements,
  type AccountPlan,
  ACTION_PRICE_MILLS,
  HOSTED_USAGE_ACTIONS,
  OWN_KEY_AI_MONTHLY_LIMIT,
  OWN_KEY_FREE_ACTIONS,
  type HostedUsageAction,
  type HostedUsageActionSummary,
  type HostedUsageSummary,
  PLAN_ACTION_LIMITS,
  PLAN_LABELS,
} from "@shared/types";
import { and, eq, lt } from "drizzle-orm";
import { getEntitlementsFor } from "./account-entitlements";
import { billedLocalAccount } from "./billed-account";
import { type LlmModelPurpose, runsOnOwnKey } from "./modelSelection";
import { QUOTA_MESSAGE } from "./quota-error";

const { hostedUsageCounters, hostedUsageReservations } = schema;

type UsageScope = {
  tenantId: string;
  userId: string;
};

type AllowanceSnapshot = {
  quotasEnabled: boolean;
  action: HostedUsageAction;
  period: string;
  requestedUnits: number;
  limitUnits: number | null;
  usedUnits: number;
  reservedUnits: number;
  availableUnits: number | null;
};

type UsageCounterRow = typeof hostedUsageCounters.$inferSelect;
type UsageReservationRow = typeof hostedUsageReservations.$inferSelect;
type UsageTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type HostedUsageReservation = {
  id: string;
  tenantId: string;
  userId: string;
  period: string;
  action: HostedUsageAction;
  reservedUnits: number;
  usedUnits: number;
  refundedUnits: number;
  status: "reserved" | "settled" | "refunded";
  idempotencyKey: string | null;
  createdAt: string;
  updatedAt: string;
};

export type HostedUsageReservationResult = {
  allowance: AllowanceSnapshot;
  reservation: HostedUsageReservation | null;
};

export type HostedUsageReservationWorkResult<T> = {
  result: T;
  usedUnits?: number;
};

/** The action to record: AI that runs on the account's own key is counted as free. */
async function billedAction(args: {
  action: HostedUsageAction;
  purpose?: LlmModelPurpose;
}): Promise<HostedUsageAction> {
  return args.purpose && OWN_KEY_FREE_ACTIONS.has(args.action) && (await runsOnOwnKey(args.purpose))
    ? "own_key_ai"
    : args.action;
}

function quotasEnabled(): boolean {
  return getJobOpsAppConfig().capabilities.quotas;
}

/** Whose quota the current work counts against; null when it is not limited. */
async function resolveUsageScope(): Promise<UsageScope | null> {
  if (!quotasEnabled()) return null;
  return isHostedAppMode() ? getHostedUsageScope() : billedLocalAccount();
}

function isHostedAppMode(): boolean {
  return getJobOpsAppConfig().appMode === "hosted";
}

/** A reservation this old belongs to work that died with its process. */
const STALE_RESERVATION_MS = 2 * 60 * 60_000;

/**
 * A subscriber's credit renews with their payment, not on the 1st, so subscribing late in a month
 * does not buy two months of it. Everyone else renews with the calendar month.
 */
function usagePeriod(entitlements: AccountEntitlements, now?: Date): string {
  const subscription = entitlements.subscription;
  return subscription?.currentPeriodEnd && ["active", "trialing"].includes(subscription.status)
    ? `sub-${subscription.currentPeriodEnd}`
    : getHostedUsagePeriod(now);
}

function getHostedUsagePeriod(now: Date = new Date()): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

function assertPositiveUnits(units: number): number {
  if (!Number.isInteger(units) || units < 1) {
    throw badRequest("Usage units must be a positive integer");
  }
  return units;
}

function assertNonNegativeUnits(units: number): number {
  if (!Number.isInteger(units) || units < 0) {
    throw badRequest("Usage units must be a non-negative integer");
  }
  return units;
}

function getHostedUsageScope(): UsageScope {
  const scope = getPrivateDataScope();
  if (!scope.userId) {
    throw badRequest("Hosted usage requires authenticated user context");
  }
  return {
    tenantId: scope.tenantId,
    userId: scope.userId,
  };
}

function getHostedReservationMutationScope(): UsageScope | null {
  return isHostedAppMode() ? getHostedUsageScope() : null;
}

function toAllowanceSnapshot(args: {
  quotasEnabled: boolean;
  action: HostedUsageAction;
  period: string;
  requestedUnits: number;
  limitUnits: number | null;
  usedUnits: number;
  reservedUnits: number;
}): AllowanceSnapshot {
  const availableUnits =
    args.limitUnits === null
      ? null
      : Math.max(0, args.limitUnits - args.usedUnits - args.reservedUnits);
  return { ...args, availableUnits };
}

function toReservation(row: UsageReservationRow): HostedUsageReservation {
  return {
    id: row.id,
    tenantId: row.tenantId,
    userId: row.userId,
    period: row.period,
    action: row.action,
    reservedUnits: row.reservedUnits,
    usedUnits: row.usedUnits,
    refundedUnits: row.refundedUnits,
    status: row.status,
    idempotencyKey: row.idempotencyKey,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function noOpAllowance(action: HostedUsageAction, units: number, now?: Date): AllowanceSnapshot {
  return toAllowanceSnapshot({
    quotasEnabled: false,
    action,
    period: getHostedUsagePeriod(now),
    requestedUnits: units,
    limitUnits: null,
    usedUnits: 0,
    reservedUnits: 0,
  });
}

function counterFilter(args: {
  tenantId: string;
  userId: string;
  period: string;
  action: HostedUsageAction;
}) {
  return and(
    eq(hostedUsageCounters.tenantId, args.tenantId),
    eq(hostedUsageCounters.userId, args.userId),
    eq(hostedUsageCounters.period, args.period),
    eq(hostedUsageCounters.action, args.action),
  );
}

function getCounter(
  tx: UsageTransaction,
  args: {
    tenantId: string;
    userId: string;
    period: string;
    action: HostedUsageAction;
  },
): UsageCounterRow | null {
  return tx.select().from(hostedUsageCounters).where(counterFilter(args)).limit(1).get() ?? null;
}

function ensureCounter(
  tx: UsageTransaction,
  args: {
    tenantId: string;
    userId: string;
    period: string;
    action: HostedUsageAction;
    limitUnits: number;
  },
): UsageCounterRow {
  const limitUnits = args.limitUnits;
  const now = new Date().toISOString();

  tx.insert(hostedUsageCounters)
    .values({
      id: randomUUID(),
      tenantId: args.tenantId,
      userId: args.userId,
      period: args.period,
      action: args.action,
      limitUnits,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();

  const counter = getCounter(tx, args);
  if (!counter) {
    throw new Error("Failed to load hosted usage counter");
  }

  if (counter.limitUnits !== limitUnits) {
    tx.update(hostedUsageCounters)
      .set({ limitUnits, updatedAt: now })
      .where(eq(hostedUsageCounters.id, counter.id))
      .run();
    return { ...counter, limitUnits, updatedAt: now };
  }

  return counter;
}

/** How many more of an action the plan allows this month by count, or null when it sets no count. */
function planAllowance(
  plan: AccountPlan,
  action: HostedUsageAction,
  counter: Pick<UsageCounterRow, "usedUnits" | "reservedUnits"> | undefined,
): number | null {
  const limit = PLAN_ACTION_LIMITS[plan]?.[action];
  if (limit === undefined) return null;
  return Math.max(0, limit - (counter?.usedUnits ?? 0) - (counter?.reservedUnits ?? 0));
}

const LIMITED_USE_NAMES: Partial<Record<HostedUsageAction, [string, string]>> = {
  pipeline_run: ["search", "searches"],
};

function planLimitMessage(plan: AccountPlan, action: HostedUsageAction): string {
  const limit = PLAN_ACTION_LIMITS[plan]?.[action] ?? 0;
  const [one, many] = LIMITED_USE_NAMES[action] ?? [action, action];
  return `The ${PLAN_LABELS[plan]} plan includes ${limit} ${limit === 1 ? one : many} a month, and this month's is used. Upgrade to Starter for more.`;
}

/** Mills already spent or set aside this month, over every action. */
function spentMills(rows: Pick<UsageCounterRow, "action" | "usedUnits" | "reservedUnits">[]) {
  return rows.reduce(
    (total, row) => total + (row.usedUnits + row.reservedUnits) * ACTION_PRICE_MILLS[row.action],
    0,
  );
}

function periodCounters(tx: UsageTransaction, scope: UsageScope, period: string) {
  return tx
    .select()
    .from(hostedUsageCounters)
    .where(
      and(
        eq(hostedUsageCounters.tenantId, scope.tenantId),
        eq(hostedUsageCounters.userId, scope.userId),
        eq(hostedUsageCounters.period, period),
      ),
    )
    .all();
}

function assertOwnKeyAllowance(args: {
  counter: UsageCounterRow;
  period: string;
  requestedUnits: number;
}): AllowanceSnapshot {
  const { usedUnits, reservedUnits } = args.counter;
  const left = Math.max(0, OWN_KEY_AI_MONTHLY_LIMIT - usedUnits - reservedUnits);
  if (args.requestedUnits > left) {
    throw unprocessableEntity(
      `This month's ${OWN_KEY_AI_MONTHLY_LIMIT} AI uses on your own key are used up.`,
      { action: "own_key_ai", period: args.period, requested: args.requestedUnits },
    );
  }
  return {
    quotasEnabled: true,
    action: "own_key_ai",
    period: args.period,
    requestedUnits: args.requestedUnits,
    limitUnits: OWN_KEY_AI_MONTHLY_LIMIT,
    usedUnits,
    reservedUnits,
    availableUnits: left,
  };
}

function assertAllowance(args: {
  tx: UsageTransaction;
  scope: UsageScope;
  counter: UsageCounterRow;
  creditMills: number;
  plan: AccountPlan;
  action: HostedUsageAction;
  period: string;
  requestedUnits: number;
}): AllowanceSnapshot {
  const price = ACTION_PRICE_MILLS[args.action];
  const left = args.creditMills - spentMills(periodCounters(args.tx, args.scope, args.period));
  if (args.action === "own_key_ai") return assertOwnKeyAllowance(args);
  const snapshot: AllowanceSnapshot = {
    quotasEnabled: true,
    action: args.action,
    period: args.period,
    requestedUnits: args.requestedUnits,
    limitUnits: args.counter.limitUnits,
    usedUnits: args.counter.usedUnits,
    reservedUnits: args.counter.reservedUnits,
    availableUnits: Math.max(0, Math.floor(left / price)),
  };

  const allowed = planAllowance(args.plan, args.action, args.counter);
  if (allowed !== null) {
    snapshot.availableUnits = Math.min(snapshot.availableUnits ?? 0, allowed);
    if (args.requestedUnits > allowed) {
      throw unprocessableEntity(planLimitMessage(args.plan, args.action), {
        action: args.action,
        period: args.period,
        requested: args.requestedUnits,
        planLimit: PLAN_ACTION_LIMITS[args.plan]?.[args.action],
      });
    }
  }

  if (args.requestedUnits * price > left) {
    throw unprocessableEntity(QUOTA_MESSAGE, {
      action: args.action,
      period: args.period,
      requested: args.requestedUnits,
      priceUsd: price / 1_000,
      remainingUsd: Math.max(0, left) / 1_000,
      creditUsd: args.creditMills / 1_000,
    });
  }

  return snapshot;
}

/** Give back credit still held by work that never reported back. */
function releaseStaleReservations(tx: UsageTransaction, scope: UsageScope, period: string): void {
  const cutoff = new Date(Date.now() - STALE_RESERVATION_MS).toISOString();
  const stale = tx
    .select()
    .from(hostedUsageReservations)
    .where(
      and(
        eq(hostedUsageReservations.tenantId, scope.tenantId),
        eq(hostedUsageReservations.userId, scope.userId),
        eq(hostedUsageReservations.period, period),
        eq(hostedUsageReservations.status, "reserved"),
        lt(hostedUsageReservations.createdAt, cutoff),
      ),
    )
    .all();
  for (const reservation of stale) {
    const counter = getCounter(tx, {
      ...scope,
      period,
      action: reservation.action,
    });
    if (counter) applyCounterDeltas(tx, counter, { reservedUnits: -reservation.reservedUnits });
    tx.update(hostedUsageReservations)
      .set({
        refundedUnits: reservation.reservedUnits,
        status: "refunded",
        updatedAt: new Date().toISOString(),
      })
      .where(eq(hostedUsageReservations.id, reservation.id))
      .run();
  }
}

/** How many of one action the whole credit buys, kept on the counter for reference. */
const unitsBought = (creditMills: number, action: HostedUsageAction) =>
  action === "own_key_ai"
    ? OWN_KEY_AI_MONTHLY_LIMIT
    : Math.floor(creditMills / ACTION_PRICE_MILLS[action]);

function getReservationById(
  tx: UsageTransaction,
  reservationId: string,
  scope?: UsageScope | null,
): UsageReservationRow | null {
  const predicate = scope
    ? and(
        eq(hostedUsageReservations.id, reservationId),
        eq(hostedUsageReservations.tenantId, scope.tenantId),
        eq(hostedUsageReservations.userId, scope.userId),
      )
    : eq(hostedUsageReservations.id, reservationId);

  return tx.select().from(hostedUsageReservations).where(predicate).limit(1).get() ?? null;
}

function getReservationByIdempotencyKey(
  tx: UsageTransaction,
  args: {
    tenantId: string;
    userId: string;
    period: string;
    action: HostedUsageAction;
    idempotencyKey: string;
  },
): UsageReservationRow | null {
  return (
    tx
      .select()
      .from(hostedUsageReservations)
      .where(
        and(
          eq(hostedUsageReservations.tenantId, args.tenantId),
          eq(hostedUsageReservations.userId, args.userId),
          eq(hostedUsageReservations.period, args.period),
          eq(hostedUsageReservations.action, args.action),
          eq(hostedUsageReservations.idempotencyKey, args.idempotencyKey),
        ),
      )
      .limit(1)
      .get() ?? null
  );
}

function applyCounterDeltas(
  tx: UsageTransaction,
  counter: UsageCounterRow,
  deltas: { usedUnits?: number; reservedUnits?: number },
): UsageCounterRow {
  const usedUnits = counter.usedUnits + (deltas.usedUnits ?? 0);
  const reservedUnits = counter.reservedUnits + (deltas.reservedUnits ?? 0);
  if (usedUnits < 0 || reservedUnits < 0) {
    throw new Error("Hosted usage counter cannot be negative");
  }

  const updatedAt = new Date().toISOString();
  tx.update(hostedUsageCounters)
    .set({ usedUnits, reservedUnits, updatedAt })
    .where(eq(hostedUsageCounters.id, counter.id))
    .run();

  return { ...counter, usedUnits, reservedUnits, updatedAt };
}

/** The plan the current user's usage is billed against, or null when no limits apply to them. */
export async function getBilledPlan(): Promise<AccountPlan | null> {
  const scope = await resolveUsageScope();
  return scope ? (await getEntitlementsFor(scope)).plan : null;
}

export async function getHostedUsageSummary(now: Date = new Date()): Promise<HostedUsageSummary> {
  const scope = await resolveUsageScope();
  const entitlements = scope ? await getEntitlementsFor(scope) : null;
  const period = entitlements ? usagePeriod(entitlements, now) : getHostedUsagePeriod(now);
  if (!scope || !entitlements) {
    return {
      tenantId: null,
      userId: null,
      period,
      quotasEnabled: false,
      creditMills: null,
      spentMills: 0,
      actions: [],
    };
  }

  const { creditMills } = entitlements;
  const rows = await db
    .select()
    .from(hostedUsageCounters)
    .where(
      and(
        eq(hostedUsageCounters.tenantId, scope.tenantId),
        eq(hostedUsageCounters.userId, scope.userId),
        eq(hostedUsageCounters.period, period),
      ),
    );
  const rowByAction = new Map(rows.map((row) => [row.action, row]));
  const actions: HostedUsageActionSummary[] = HOSTED_USAGE_ACTIONS.map((action) => {
    const row = rowByAction.get(action);
    const planLimit = PLAN_ACTION_LIMITS[entitlements.plan]?.[action];
    const limitUnits = Math.min(unitsBought(creditMills, action), planLimit ?? Infinity);
    const usedUnits = row?.usedUnits ?? 0;
    const reservedUnits = row?.reservedUnits ?? 0;
    const allowed = planAllowance(entitlements.plan, action, row) ?? Infinity;
    return {
      action,
      period,
      usedUnits,
      reservedUnits,
      limitUnits,
      availableUnits: Math.min(
        allowed,
        Math.max(
          0,
          action === "own_key_ai"
            ? limitUnits - usedUnits - reservedUnits
            : Math.floor((creditMills - spentMills(rows)) / ACTION_PRICE_MILLS[action]),
        ),
      ),
    };
  });

  return {
    tenantId: scope.tenantId,
    userId: scope.userId,
    period,
    quotasEnabled: true,
    creditMills,
    spentMills: spentMills(rows),
    actions,
  };
}

type HostedUsageArgs = {
  action: HostedUsageAction;
  /** The AI purpose of the work, so a call on the account's own key is not charged. */
  purpose?: LlmModelPurpose;
  units?: number;
  now?: Date;
};

/** Asserts the allowance for `args` and, when `consume` is set, records the units as used. */
async function checkHostedUsageAllowance(
  args: HostedUsageArgs,
  consume: boolean,
): Promise<AllowanceSnapshot> {
  const units = assertPositiveUnits(args.units ?? 1);
  const scope = await resolveUsageScope();
  if (!scope) {
    return noOpAllowance(args.action, units, args.now);
  }

  const entitlements = await getEntitlementsFor(scope);
  const period = usagePeriod(entitlements, args.now);
  const { creditMills } = entitlements;

  return db.transaction((tx) => {
    releaseStaleReservations(tx, scope, period);
    const counter = ensureCounter(tx, {
      ...scope,
      period,
      action: args.action,
      limitUnits: unitsBought(creditMills, args.action),
    });
    const before = assertAllowance({
      tx,
      scope,
      creditMills,
      plan: entitlements.plan,
      counter,
      action: args.action,
      period,
      requestedUnits: units,
    });
    if (consume) {
      applyCounterDeltas(tx, counter, { usedUnits: units });
    }
    return before;
  });
}

export function requireHostedUsageAllowance(args: HostedUsageArgs): Promise<AllowanceSnapshot> {
  return checkHostedUsageAllowance(args, false);
}

export function consumeHostedUsage(args: HostedUsageArgs): Promise<AllowanceSnapshot> {
  return checkHostedUsageAllowance(args, true);
}

export async function reserveHostedUsage(request: {
  action: HostedUsageAction;
  purpose?: LlmModelPurpose;
  units?: number;
  idempotencyKey?: string | null;
  now?: Date;
}): Promise<HostedUsageReservationResult> {
  const units = assertPositiveUnits(request.units ?? 1);
  const scope = await resolveUsageScope();
  const args = scope ? { ...request, action: await billedAction(request) } : request;
  if (!scope) {
    return {
      allowance: noOpAllowance(args.action, units, args.now),
      reservation: null,
    };
  }

  const entitlements = await getEntitlementsFor(scope);
  const period = usagePeriod(entitlements, args.now);
  const idempotencyKey = args.idempotencyKey?.trim() || null;
  const { creditMills } = entitlements;

  return db.transaction((tx) => {
    releaseStaleReservations(tx, scope, period);
    if (idempotencyKey) {
      const existing = getReservationByIdempotencyKey(tx, {
        ...scope,
        period,
        action: args.action,
        idempotencyKey,
      });
      if (existing) {
        const counter = ensureCounter(tx, {
          ...scope,
          period,
          action: args.action,
          limitUnits: unitsBought(creditMills, args.action),
        });
        return {
          allowance: toAllowanceSnapshot({
            quotasEnabled: true,
            action: args.action,
            period,
            requestedUnits: existing.reservedUnits,
            limitUnits: counter.limitUnits,
            usedUnits: counter.usedUnits,
            reservedUnits: counter.reservedUnits,
          }),
          reservation: toReservation(existing),
        };
      }
    }

    const counter = ensureCounter(tx, {
      ...scope,
      period,
      action: args.action,
      limitUnits: unitsBought(creditMills, args.action),
    });
    const before = assertAllowance({
      tx,
      scope,
      creditMills,
      plan: entitlements.plan,
      counter,
      action: args.action,
      period,
      requestedUnits: units,
    });
    applyCounterDeltas(tx, counter, { reservedUnits: units });

    const nowIso = new Date().toISOString();
    const reservationId = randomUUID();
    tx.insert(hostedUsageReservations)
      .values({
        id: reservationId,
        ...scope,
        period,
        action: args.action,
        reservedUnits: units,
        idempotencyKey,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .run();

    const reservation = getReservationById(tx, reservationId, scope);
    if (!reservation) {
      throw new Error("Failed to load hosted usage reservation");
    }
    return {
      allowance: before,
      reservation: toReservation(reservation),
    };
  });
}

export async function settleHostedUsageReservation(args: {
  reservationId: string;
  usedUnits: number;
}): Promise<HostedUsageReservation> {
  const usedUnits = assertNonNegativeUnits(args.usedUnits);
  const scope = getHostedReservationMutationScope();
  return db.transaction((tx) => {
    const reservation = getReservationById(tx, args.reservationId, scope);
    if (!reservation) {
      throw notFound("Hosted usage reservation not found");
    }
    if (usedUnits > reservation.reservedUnits) {
      throw badRequest("Used units cannot exceed reserved units");
    }
    // Work that outlived the stale cutoff (a search paused for hours) had its credit handed back
    // while it ran. It did finish, so it is still charged.
    const finishedLate = reservation.status === "refunded" && usedUnits > 0;
    if (reservation.status !== "reserved" && !finishedLate) {
      return toReservation(reservation);
    }

    const counter = getCounter(tx, {
      tenantId: reservation.tenantId,
      userId: reservation.userId,
      period: reservation.period,
      action: reservation.action,
    });
    if (!counter) throw new Error("Hosted usage counter not found");
    applyCounterDeltas(tx, counter, {
      usedUnits,
      reservedUnits: finishedLate ? 0 : -reservation.reservedUnits,
    });

    const refundedUnits = reservation.reservedUnits - usedUnits;
    const status = usedUnits > 0 ? "settled" : "refunded";
    const updatedAt = new Date().toISOString();
    tx.update(hostedUsageReservations)
      .set({
        usedUnits,
        refundedUnits,
        status,
        updatedAt,
      })
      .where(eq(hostedUsageReservations.id, reservation.id))
      .run();

    return {
      ...toReservation(reservation),
      usedUnits,
      refundedUnits,
      status,
      updatedAt,
    };
  });
}

export async function refundHostedUsageReservation(
  reservationId: string,
): Promise<HostedUsageReservation> {
  const scope = getHostedReservationMutationScope();
  return db.transaction((tx) => {
    const reservation = getReservationById(tx, reservationId, scope);
    if (!reservation) {
      throw notFound("Hosted usage reservation not found");
    }
    if (reservation.status !== "reserved") {
      return toReservation(reservation);
    }

    const counter = getCounter(tx, {
      tenantId: reservation.tenantId,
      userId: reservation.userId,
      period: reservation.period,
      action: reservation.action,
    });
    if (!counter) throw new Error("Hosted usage counter not found");
    applyCounterDeltas(tx, counter, {
      reservedUnits: -reservation.reservedUnits,
    });

    const updatedAt = new Date().toISOString();
    tx.update(hostedUsageReservations)
      .set({
        usedUnits: 0,
        refundedUnits: reservation.reservedUnits,
        status: "refunded",
        updatedAt,
      })
      .where(eq(hostedUsageReservations.id, reservation.id))
      .run();

    return {
      ...toReservation(reservation),
      usedUnits: 0,
      refundedUnits: reservation.reservedUnits,
      status: "refunded",
      updatedAt,
    };
  });
}

export async function withHostedUsageReservation<T>(
  args: {
    action: HostedUsageAction;
    purpose?: LlmModelPurpose;
    units?: number;
    idempotencyKey?: string | null;
    now?: Date;
  },
  work: () => Promise<HostedUsageReservationWorkResult<T>>,
): Promise<T> {
  const reserved = await reserveHostedUsage(args);
  const reservationId = reserved.reservation?.id;
  const reservedUnits = reserved.reservation?.reservedUnits ?? args.units ?? 1;

  try {
    const { result, usedUnits = reservedUnits } = await work();
    if (reservationId) {
      await settleHostedUsageReservation({
        reservationId,
        usedUnits: Math.min(Math.max(0, usedUnits), reservedUnits),
      });
    }
    return result;
  } catch (error) {
    if (reservationId) {
      try {
        await refundHostedUsageReservation(reservationId);
      } catch {
        // Preserve the original work failure. A later summary still exposes
        // the reserved units if refunding unexpectedly fails.
      }
    }
    throw error;
  }
}
