/**
 * JOB-command-165: the bounded in-run retry. Only a provider failure that
 * DataForSEO confirmed it did not bill (its receipt says cost 0) is retried,
 * at most MAX_IN_RUN_RETRIES times. A billed failure, a timeout and an
 * UPSTREAM_UNAVAILABLE without a receipt (possibly billed) are never retried:
 * they are stored as failed with the reason. Fixtures only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowStep } from "cloudflare:workers";
import { AppError } from "@/server/lib/errors";
import { DataforseoChargedTaskError } from "@/server/lib/dataforseo/envelope";
import { MAX_IN_RUN_RETRIES, runLiveCheck } from "./rankCheckPaths";

const mocks = vi.hoisted(() => ({
  insertSnapshots: vi.fn(),
  setRunErrorIfEmpty: vi.fn(),
  updateRun: vi.fn(),
  getSnapshotsForRun: vi.fn(),
  refreshRunReceipt: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({}));
vi.mock(
  "@/server/features/rank-tracking/repositories/RankTrackingRepository",
  () => ({ RankTrackingRepository: mocks }),
);
vi.mock("@/server/workflows/pgStep", () => ({
  pgStep: (_s: unknown, _n: string, _c: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/server/lib/dataforseo", () => ({
  fetchRankCheckTaskResult: vi.fn(),
  MAX_TASKS_PER_POST: 100,
}));

const KEYWORD = { id: "kw_retry", keyword: "custom closets airdrie" };
const ok = {
  keywordId: KEYWORD.id,
  keyword: KEYWORD.keyword,
  position: 3,
  url: "https://a1closets.ca/",
  serpFeatures: [],
};
// DataForSEO answered with the task error and its receipt: cost 0.
const unbilled = () =>
  new DataforseoChargedTaskError(
    "Internal SE Server Error.",
    { path: ["v3", "serp"], costUsd: 0 },
    false,
    "UPSTREAM_UNAVAILABLE",
  );
// No receipt: the request may have been accepted and billed.
const timedOut = () => {
  const error = new AppError(
    "UPSTREAM_UNAVAILABLE",
    "DataForSEO request timed out on /v3/serp/google/organic/live/advanced",
  );
  error.name = "DataForSEOTimeoutError";
  return error;
};
const http5xx = () =>
  new AppError(
    "UPSTREAM_UNAVAILABLE",
    "DataForSEO HTTP 502 on /v3/serp/google/organic/live/advanced",
  );
const billed = () =>
  new DataforseoChargedTaskError(
    "Internal SE Server Error.",
    { path: ["v3", "serp"], costUsd: 0.002 },
    false,
    "UPSTREAM_UNAVAILABLE",
  );

async function run(rankCheck: ReturnType<typeof vi.fn>) {
  await runLiveCheck(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- steps run directly through the pgStep mock
    {} as WorkflowStep,
    {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only serp.rankCheck is exercised
      client: { serp: { rankCheck } } as never,
      keywords: [KEYWORD],
      devices: "mobile",
      serpDepth: 20,
      domain: "a1closets.ca",
      locationCode: 1002451,
      languageCode: "en",
      runId: "run_retry",
    },
  );
  return mocks.insertSnapshots.mock.calls.flatMap(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- rows are the snapshot insert payloads
    (call) => call[0] as Record<string, unknown>[],
  );
}

describe("JOB-command-165: bounded in-run retry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.insertSnapshots.mockResolvedValue(undefined);
    mocks.setRunErrorIfEmpty.mockResolvedValue(undefined);
    mocks.updateRun.mockResolvedValue(undefined);
    mocks.refreshRunReceipt.mockResolvedValue(undefined);
  });

  it("retries a failure DataForSEO confirmed unbilled and stores the result as checked", async () => {
    const rankCheck = vi
      .fn()
      .mockRejectedValueOnce(unbilled())
      .mockResolvedValueOnce(ok);
    const rows = await run(rankCheck);
    expect(rankCheck).toHaveBeenCalledTimes(2);
    expect(rows).toEqual([
      expect.objectContaining({ position: 3, state: "checked" }),
    ]);
    // Each attempt settles under its own stable key (run, step,
    // keyword/device, attempt), so a replayed step finds the same records.
    expect(
      rankCheck.mock.calls.map(
        (call) =>
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the rankCheck input carries the settlement ref
          (call[0] as { rankCheckSettlement: unknown }).rankCheckSettlement,
      ),
    ).toEqual([
      { runId: "run_retry", key: "run_retry:live-batch-0:kw_retry:mobile:0" },
      { runId: "run_retry", key: "run_retry:live-batch-0:kw_retry:mobile:1" },
    ]);
    expect(mocks.refreshRunReceipt).toHaveBeenCalledWith("run_retry");
  });

  it("CONTRACT: never retries a timeout that may already be billed; stores it failed with the reason", async () => {
    const rankCheck = vi
      .fn()
      .mockRejectedValueOnce(timedOut())
      .mockResolvedValueOnce(ok);
    const rows = await run(rankCheck);
    expect(rankCheck).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ position: null, state: "failed" });
    expect(String(rows[0].failureReason)).toContain(
      "possibly billed by DataForSEO; not retried",
    );
  });

  it("CONTRACT: never retries an UPSTREAM_UNAVAILABLE without a charged-task receipt", async () => {
    const rankCheck = vi
      .fn()
      .mockRejectedValueOnce(http5xx())
      .mockResolvedValueOnce(ok);
    const rows = await run(rankCheck);
    expect(rankCheck).toHaveBeenCalledTimes(1);
    expect(rows).toEqual([
      expect.objectContaining({
        state: "failed",
        failureReason:
          "DataForSEO HTTP 502 on /v3/serp/google/organic/live/advanced (outcome unknown, possibly billed by DataForSEO; not retried)",
      }),
    ]);
  });

  it(`stops after ${MAX_IN_RUN_RETRIES} retries and stores state=failed with the reason`, async () => {
    const rankCheck = vi.fn().mockRejectedValue(unbilled());
    const rows = await run(rankCheck);
    expect(rankCheck).toHaveBeenCalledTimes(1 + MAX_IN_RUN_RETRIES);
    expect(rows).toEqual([
      expect.objectContaining({
        position: null,
        state: "failed",
        failureReason: "Internal SE Server Error.",
      }),
    ]);
  });

  it("never retries a billed failure; its cost reaches the run only through the settlement records", async () => {
    const rankCheck = vi.fn().mockRejectedValue(billed());
    const rows = await run(rankCheck);
    expect(rankCheck).toHaveBeenCalledTimes(1);
    expect(rows).toEqual([expect.objectContaining({ state: "failed" })]);
    // No additive cost patch on the run: the receipt is re-derived (SET)
    // from the settlement records, so a replay cannot add it twice.
    expect(
      mocks.updateRun.mock.calls.some(
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- updateRun's second argument is the run patch
        (call) => "billedFailureCostUsd" in (call[1] as object),
      ),
    ).toBe(false);
    expect(mocks.refreshRunReceipt).toHaveBeenCalledWith("run_retry");
  });

  it("does not retry a failure that is ours (no credits)", async () => {
    const rankCheck = vi
      .fn()
      .mockRejectedValue(
        new AppError("INSUFFICIENT_CREDITS", "Insufficient credits"),
      );
    const rows = await run(rankCheck);
    expect(rankCheck).toHaveBeenCalledTimes(1);
    expect(rows).toEqual([
      expect.objectContaining({
        state: "failed",
        failureReason: "Insufficient credits",
      }),
    ]);
  });
});
