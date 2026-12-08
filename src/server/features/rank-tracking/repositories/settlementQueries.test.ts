/**
 * JOB-command-165: a run's receipt is SET from its settlement records, never
 * incremented, so refreshing after a replayed step gives the same totals.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  records: [] as Array<{ costUsd: number; billedFailure: boolean }>,
  sets: [] as unknown[],
}));

vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@/db/schema", () => ({
  rankCheckRuns: { id: "id" },
  rankCheckSettlements: {
    key: "key",
    runId: "run_id",
    costUsd: "cost_usd",
    billedFailure: "billed_failure",
    monthlyState: "monthly_state",
    topupState: "topup_state",
  },
}));
vi.mock("drizzle-orm", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  eq: () => undefined,
  and: () => undefined,
}));
vi.mock("@/db", () => ({
  db: {
    select: () => ({
      from: () => ({ where: async () => state.records }),
    }),
    update: () => ({
      set: (patch: unknown) => {
        state.sets.push(patch);
        return { where: async () => undefined };
      },
    }),
  },
}));

import { refreshRunReceipt } from "./settlementQueries";

describe("CONTRACT: refreshRunReceipt sets the run receipt from its records", () => {
  beforeEach(() => {
    state.sets = [];
    // 29 checked calls + 4 billed failed calls at 0.002 each (12 Oct shape).
    state.records = [
      ...Array.from({ length: 29 }, () => ({
        costUsd: 0.002,
        billedFailure: false,
      })),
      ...Array.from({ length: 4 }, () => ({
        costUsd: 0.002,
        billedFailure: true,
      })),
    ];
  });

  it("sets totals (plain values, no SQL increment) and is stable when repeated", async () => {
    await refreshRunReceipt("run_a1");
    await refreshRunReceipt("run_a1");
    expect(state.sets).toEqual([
      {
        providerCostUsd: 0.066,
        providerCalls: 33,
        billedFailureCostUsd: 0.008,
      },
      {
        providerCostUsd: 0.066,
        providerCalls: 33,
        billedFailureCostUsd: 0.008,
      },
    ]);
  });

  it("a run with no records gets a known zero receipt", async () => {
    state.records = [];
    await refreshRunReceipt("run_empty");
    expect(state.sets).toEqual([
      { providerCostUsd: 0, providerCalls: 0, billedFailureCostUsd: 0 },
    ]);
  });
});
