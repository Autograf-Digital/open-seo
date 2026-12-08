import {
  captureUsageCreditSpend,
  debitUsageCredits,
  planUsageCreditSpend,
  type BillingCustomerContext,
} from "@/server/billing/subscription";
import {
  getSettlement,
  insertSettlementIfAbsent,
  transitionSettlementLeg,
  type RankCheckSettlement,
  type SettlementBalance,
} from "@/server/features/rank-tracking/repositories/settlementQueries";
import type { DataforseoApiCallCost } from "@/server/lib/dataforseo/envelope";
import type { CreditFeature } from "@/shared/billing-credit-features";

/**
 * Names one metered DataForSEO call of a rank check run (JOB-command-165).
 * `key` must be stable across replays of the same call: run id + workflow
 * step + keyword/device (+ attempt), or run id + task-post batch.
 */
export interface RankCheckSettlementRef {
  runId: string;
  key: string;
}

type Debit = {
  customer: BillingCustomerContext;
  customerId: string;
  monthlyRemaining: number;
  creditFeature: CreditFeature;
};

/**
 * Settle one rank-check call idempotently.
 *
 * 1. The settlement record (provider cost and the credit plan, with the
 *    existing markup and rounding) is written BEFORE any debit. A replay
 *    finds the stored record and reuses its plan, never a fresh one.
 * 2. Each balance is debited only after this call claims it from `pending`
 *    to `attempting`, and is marked `done` after Autumn accepts it.
 * 3. A debit that throws, or one found still `attempting` (an earlier
 *    attempt stopped mid-debit), becomes `unconfirmed`: Autumn's track() has
 *    no idempotency key, so whether it landed is unknown and it is NOT
 *    debited again. Reconcile it by its settlement key, which travels on the
 *    Autumn event as `settlementKey`.
 *
 * A zero-cost call writes a record (it is part of the run's receipt) with
 * nothing to debit. Without `debit` (self-hosted mode) only the record is
 * written. The run's totals are refreshed by the caller from these records.
 */
export async function settleRankCheckCall(args: {
  settlement: RankCheckSettlementRef;
  billing: DataforseoApiCallCost;
  billedFailure: boolean;
  debit: Debit | null;
}): Promise<RankCheckSettlement> {
  const { settlement, billing, debit } = args;
  const plan = debit
    ? planUsageCreditSpend(billing.costUsd, debit.monthlyRemaining)
    : {
        totalCostUsd: 0,
        totalCostCredits: 0,
        monthlyCredits: 0,
        topupCredits: 0,
      };
  const stored = await insertSettlementIfAbsent({
    key: settlement.key,
    runId: settlement.runId,
    costUsd: billing.costUsd,
    billedFailure: args.billedFailure,
    totalCostCredits: plan.totalCostCredits,
    monthlyCredits: plan.monthlyCredits,
    topupCredits: plan.topupCredits,
    monthlyState: plan.monthlyCredits > 0 ? "pending" : "none",
    topupState: plan.topupCredits > 0 ? "pending" : "none",
  });
  if (stored.costUsd !== billing.costUsd) {
    console.warn(
      `[rank-settlement] ${settlement.key} replayed with cost ${billing.costUsd}; keeping the recorded ${stored.costUsd}`,
    );
  }
  if (!debit) return stored;

  let debited = false;
  for (const balance of ["monthly", "topup"] as const) {
    const state =
      balance === "monthly" ? stored.monthlyState : stored.topupState;
    if (state === "attempting") {
      // An earlier attempt claimed this debit and never confirmed it.
      await transitionSettlementLeg(
        settlement.key,
        balance,
        "attempting",
        "unconfirmed",
      );
      console.warn(
        `[rank-settlement] ${settlement.key}:${balance} debit outcome unknown from an earlier attempt; not debited again`,
      );
      continue;
    }
    if (state !== "pending") continue;
    if (
      !(await transitionSettlementLeg(
        settlement.key,
        balance,
        "pending",
        "attempting",
      ))
    ) {
      continue;
    }
    try {
      await debitUsageCredits({
        customerId: debit.customerId,
        balance,
        credits: credits(stored, balance),
        properties: {
          currency: "USD",
          creditFeature: debit.creditFeature,
          totalCostUsd: roundedCost(stored),
          totalCostCredits: stored.totalCostCredits,
          provider: "dataforseo",
          paths: [billing.path.join("/")],
          fromCache: false,
          rankCheckRunId: settlement.runId,
          settlementKey: `${settlement.key}:${balance}`,
        },
      });
    } catch (error) {
      await transitionSettlementLeg(
        settlement.key,
        balance,
        "attempting",
        "unconfirmed",
      );
      throw error;
    }
    await transitionSettlementLeg(
      settlement.key,
      balance,
      "attempting",
      "done",
    );
    debited = true;
  }

  if (debited) {
    await captureUsageCreditSpend({
      customer: debit.customer,
      creditFeature: debit.creditFeature,
      totalCostUsd: roundedCost(stored),
      totalCostCredits: stored.totalCostCredits,
      monthlyCredits: stored.monthlyCredits,
      topupCredits: stored.topupCredits,
    });
  }
  return (await getSettlement(settlement.key)) ?? stored;
}

function credits(row: RankCheckSettlement, balance: SettlementBalance) {
  return balance === "monthly" ? row.monthlyCredits : row.topupCredits;
}

/** The marked-up USD of the stored cost (same markup and rounding). */
function roundedCost(row: RankCheckSettlement) {
  return planUsageCreditSpend(row.costUsd, 0).totalCostUsd;
}
