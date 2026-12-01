/**
 * JOB-command-165: the bounded in-run retry. Only a provider failure that
 * DataForSEO did not bill is retried, at most MAX_IN_RUN_RETRIES times; a
 * billed failure is never retried (it would be paid twice). Fixtures only.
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
const unbilled = () =>
  new AppError("UPSTREAM_UNAVAILABLE", "Internal SE Server Error.");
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
  });

  it("retries an unbilled provider failure and stores the result as checked", async () => {
    const rankCheck = vi
      .fn()
      .mockRejectedValueOnce(unbilled())
      .mockResolvedValueOnce(ok);
    const rows = await run(rankCheck);
    expect(rankCheck).toHaveBeenCalledTimes(2);
    expect(rows).toEqual([
      expect.objectContaining({ position: 3, state: "checked" }),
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
    expect(
      mocks.updateRun.mock.calls.some(
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- updateRun's second argument is the run patch
        (call) => "billedFailureCostUsd" in (call[1] as object),
      ),
    ).toBe(false);
  });

  it("never retries a billed failure, and records its provider cost once", async () => {
    const rankCheck = vi.fn().mockRejectedValue(billed());
    const rows = await run(rankCheck);
    expect(rankCheck).toHaveBeenCalledTimes(1);
    expect(rows).toEqual([expect.objectContaining({ state: "failed" })]);
    expect(mocks.updateRun).toHaveBeenCalledWith("run_retry", {
      billedFailureCostUsd: 0.002,
    });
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
