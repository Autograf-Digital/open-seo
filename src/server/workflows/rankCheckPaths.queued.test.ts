/**
 * JOB-command-165: the queued path re-runs a keyword/device on the live
 * endpoint only when DataForSEO confirmed it did not bill it. A queued task
 * that failed, one still queued when the window closes, a billed rejection
 * and a post whose outcome is unknown are stored as failed with the reason,
 * never paid for a second time. Fixtures only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowStep } from "cloudflare:workers";
import { AppError } from "@/server/lib/errors";
import { DataforseoChargedTaskError } from "@/server/lib/dataforseo/envelope";
import { runQueuedCheck } from "./rankCheckPaths";

const mocks = vi.hoisted(() => ({
  insertSnapshots: vi.fn(),
  setRunErrorIfEmpty: vi.fn(),
  updateRun: vi.fn(),
  getSnapshotsForRun: vi.fn(),
  refreshRunReceipt: vi.fn(),
  fetchRankCheckTaskResult: vi.fn(),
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
  fetchRankCheckTaskResult: mocks.fetchRankCheckTaskResult,
  MAX_TASKS_PER_POST: 100,
}));

const RUN = "run_queued";
const KW = [
  { id: "kw_a", keyword: "closet organizers calgary" },
  { id: "kw_b", keyword: "custom closets airdrie" },
];
const task = (k: { id: string; keyword: string }) => ({
  keyword: k.keyword,
  keywordId: k.id,
  device: "mobile" as const,
});
const ok = (k: { id: string; keyword: string }) => ({
  keywordId: k.id,
  keyword: k.keyword,
  position: 2,
  url: "https://a1closets.ca/",
  serpFeatures: [],
});

async function run(serp: {
  rankCheckTaskPost: ReturnType<typeof vi.fn>;
  rankCheck: ReturnType<typeof vi.fn>;
}) {
  const stats = await runQueuedCheck(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- steps run directly through the pgStep mock; sleep is a no-op
    { sleep: vi.fn().mockResolvedValue(undefined) } as unknown as WorkflowStep,
    {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only serp is exercised
      client: { serp } as never,
      keywords: KW,
      devices: "mobile",
      serpDepth: 20,
      domain: "a1closets.ca",
      locationCode: 1002451,
      languageCode: "en",
      runId: RUN,
    },
  );
  const rows = mocks.insertSnapshots.mock.calls.flatMap(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- rows are the snapshot insert payloads
    (call) => call[0] as Record<string, unknown>[],
  );
  return { stats, rows };
}

describe("JOB-command-165: queued path never re-runs possibly billed work", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const fn of [
      mocks.insertSnapshots,
      mocks.setRunErrorIfEmpty,
      mocks.updateRun,
      mocks.refreshRunReceipt,
    ])
      fn.mockResolvedValue(undefined);
    mocks.getSnapshotsForRun.mockResolvedValue([]);
  });

  it("CONTRACT: a queued task that failed at DataForSEO is stored failed, not re-run live", async () => {
    const rankCheckTaskPost = vi.fn().mockResolvedValue({
      posted: KW.map((k, i) => ({ ...task(k), taskId: `t${i}` })),
      rejected: [],
    });
    mocks.fetchRankCheckTaskResult.mockImplementation(
      async ({ keywordId }: { keywordId: string }) =>
        keywordId === "kw_a"
          ? { status: "completed", result: ok(KW[0]) }
          : { status: "failed", message: "Internal SE Server Error." },
    );
    const rankCheck = vi.fn();
    const { stats, rows } = await run({ rankCheckTaskPost, rankCheck });
    expect(rankCheck).not.toHaveBeenCalled();
    expect(rows).toContainEqual(
      expect.objectContaining({
        trackingKeywordId: "kw_b",
        state: "failed",
        position: null,
        failureReason:
          "Queued task failed at DataForSEO (billed; not retried): Internal SE Server Error.",
      }),
    );
    expect(stats).toMatchObject({ fallbackTasks: 0, notRetried: 1 });
  });

  it("CONTRACT: a task still queued when the window closes is stored failed, not re-run live", async () => {
    const rankCheckTaskPost = vi.fn().mockResolvedValue({
      posted: KW.map((k, i) => ({ ...task(k), taskId: `t${i}` })),
      rejected: [],
    });
    mocks.fetchRankCheckTaskResult.mockResolvedValue({ status: "pending" });
    const rankCheck = vi.fn();
    const { stats, rows } = await run({ rankCheckTaskPost, rankCheck });
    expect(rankCheck).not.toHaveBeenCalled();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.state).toBe("failed");
      expect(String(row.failureReason)).toContain("not re-run live");
    }
    expect(stats.notRetried).toBe(2);
  });

  it("CONTRACT: a post that timed out (outcome unknown) is stored failed, not re-run live", async () => {
    const timeout = new AppError(
      "UPSTREAM_UNAVAILABLE",
      "DataForSEO request timed out on /v3/serp/google/organic/task_post",
    );
    const rankCheckTaskPost = vi.fn().mockRejectedValue(timeout);
    const rankCheck = vi.fn();
    const { stats, rows } = await run({ rankCheckTaskPost, rankCheck });
    expect(rankCheck).not.toHaveBeenCalled();
    expect(rows).toHaveLength(2);
    expect(rows[0].state).toBe("failed");
    expect(String(rows[0].failureReason)).toContain(
      "possibly billed by DataForSEO; not retried",
    );
    expect(stats).toMatchObject({
      queueTasks: 0,
      fallbackTasks: 0,
      notRetried: 2,
    });
  });

  it("a post DataForSEO answered with a cost-0 receipt is re-run live (confirmed unbilled)", async () => {
    const rankCheckTaskPost = vi
      .fn()
      .mockRejectedValue(
        new DataforseoChargedTaskError(
          "Internal Error.",
          { path: ["v3", "serp"], costUsd: 0 },
          false,
          "UPSTREAM_UNAVAILABLE",
        ),
      );
    const rankCheck = vi
      .fn()
      .mockImplementation(async (input: { keywordId: string }) =>
        ok(KW.find((k) => k.id === input.keywordId)!),
      );
    const { stats, rows } = await run({ rankCheckTaskPost, rankCheck });
    expect(rankCheck).toHaveBeenCalledTimes(2);
    expect(rows.every((row) => row.state === "checked")).toBe(true);
    expect(stats).toMatchObject({ fallbackTasks: 2, fallbackChecked: 2 });
    // The fallback calls settle under their own keys.
    expect(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the rankCheck input carries the settlement ref
      (rankCheck.mock.calls[0][0] as { rankCheckSettlement: { key: string } })
        .rankCheckSettlement.key,
    ).toBe(`${RUN}:fallback-batch-0:kw_a:mobile:0`);
  });

  it("re-runs only the rejected task DataForSEO did not bill; a billed rejection is stored failed", async () => {
    const rankCheckTaskPost = vi.fn().mockResolvedValue({
      posted: [],
      rejected: [
        { ...task(KW[0]), costUsd: 0, message: "Task Limit Exceeded" },
        { ...task(KW[1]), costUsd: 0.0006, message: "Internal Error." },
      ],
    });
    const rankCheck = vi.fn().mockResolvedValue(ok(KW[0]));
    const { stats, rows } = await run({ rankCheckTaskPost, rankCheck });
    expect(rankCheck).toHaveBeenCalledTimes(1);
    expect(rankCheck.mock.calls[0][0]).toMatchObject({ keywordId: "kw_a" });
    expect(rows).toContainEqual(
      expect.objectContaining({
        trackingKeywordId: "kw_b",
        state: "failed",
        failureReason:
          "DataForSEO rejected the queued task and billed it: Internal Error.",
      }),
    );
    expect(stats).toMatchObject({ fallbackTasks: 1, notRetried: 1 });
  });

  it("each task post settles under run id + post batch, and the run receipt is refreshed", async () => {
    const rankCheckTaskPost = vi.fn().mockResolvedValue({
      posted: KW.map((k, i) => ({ ...task(k), taskId: `t${i}` })),
      rejected: [],
    });
    mocks.fetchRankCheckTaskResult.mockImplementation(
      async ({ keywordId }: { keywordId: string }) => ({
        status: "completed",
        result: ok(KW.find((k) => k.id === keywordId)!),
      }),
    );
    await run({ rankCheckTaskPost, rankCheck: vi.fn() });
    expect(rankCheckTaskPost.mock.calls[0][0]).toMatchObject({
      rankCheckSettlement: { runId: RUN, key: `${RUN}:post-tasks-0` },
    });
    expect(mocks.refreshRunReceipt).toHaveBeenCalledWith(RUN);
  });
});
