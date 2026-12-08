import { and, eq } from "drizzle-orm";
import type { InferSelectModel } from "drizzle-orm";
import { db } from "@/db";
import { rankCheckRuns, rankCheckSettlements } from "@/db/schema";

// ---------------------------------------------------------------------------
// Rank check settlements (JOB-command-165). One record per metered DataForSEO
// call of a run, written before any debit and keyed by a stable settlement
// key, so replays and partial failures can be reconciled without charging
// twice. See rankCheckSettlement.ts for the state machine.
// ---------------------------------------------------------------------------

export type RankCheckSettlement = InferSelectModel<typeof rankCheckSettlements>;
export type SettlementBalance = "monthly" | "topup";
type SettlementLegState = RankCheckSettlement["monthlyState"];

/** Insert the record unless one with this key exists; return the stored one. */
export async function insertSettlementIfAbsent(
  row: Omit<RankCheckSettlement, "createdAt">,
): Promise<RankCheckSettlement> {
  await db.insert(rankCheckSettlements).values(row).onConflictDoNothing();
  const stored = await getSettlement(row.key);
  if (!stored) throw new Error(`Settlement ${row.key} was not stored`);
  return stored;
}

export async function getSettlement(
  key: string,
): Promise<RankCheckSettlement | null> {
  const rows = await db
    .select()
    .from(rankCheckSettlements)
    .where(eq(rankCheckSettlements.key, key))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Move one balance's debit state from `from` to `to`. Conditional on the
 * current state, so only one caller can claim a pending debit. Returns
 * whether this call made the change.
 */
export async function transitionSettlementLeg(
  key: string,
  balance: SettlementBalance,
  from: SettlementLegState,
  to: SettlementLegState,
): Promise<boolean> {
  const column =
    balance === "monthly"
      ? rankCheckSettlements.monthlyState
      : rankCheckSettlements.topupState;
  const changed = await db
    .update(rankCheckSettlements)
    .set(balance === "monthly" ? { monthlyState: to } : { topupState: to })
    .where(and(eq(rankCheckSettlements.key, key), eq(column, from)))
    .returning({ key: rankCheckSettlements.key });
  return changed.length > 0;
}

/**
 * Set the run's receipt from its settlement records: the provider cost and
 * call count of everything it settled, and the part that was billed for
 * failed keywords. A SET derived from the records, never an increment, so
 * calling it again (or after a replayed step) gives the same totals.
 */
export async function refreshRunReceipt(runId: string): Promise<void> {
  const rows = await db
    .select({
      costUsd: rankCheckSettlements.costUsd,
      billedFailure: rankCheckSettlements.billedFailure,
    })
    .from(rankCheckSettlements)
    .where(eq(rankCheckSettlements.runId, runId));
  let providerCostUsd = 0;
  let billedFailureCostUsd = 0;
  for (const row of rows) {
    providerCostUsd += row.costUsd;
    if (row.billedFailure) billedFailureCostUsd += row.costUsd;
  }
  await db
    .update(rankCheckRuns)
    .set({
      providerCostUsd: roundUsd(providerCostUsd),
      providerCalls: rows.length,
      billedFailureCostUsd: roundUsd(billedFailureCostUsd),
    })
    .where(eq(rankCheckRuns.id, runId));
}

/** Float sums of provider costs drift in the last bits; keep 1e-6 USD. */
function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}
