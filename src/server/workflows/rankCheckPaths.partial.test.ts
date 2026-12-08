/**
 * JOB-command-165 t01 reproductions (failing on main by design; t02 fixes).
 * A partial live rank run must persist a failed keyword/device as an explicit
 * failure with the provider's reason, not drop it so it later reads as a null
 * ("checked, not ranked") position.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowStep } from "cloudflare:workers";
import { DataforseoChargedTaskError } from "@/server/lib/dataforseo/envelope";
import {
  A1_FAILED_INDEXES,
  A1_FAILED_KEYWORDS,
  A1_FAILURE_MESSAGE,
  A1_KEYWORDS,
  A1_RUN_ID,
  a1CheckedPosition,
} from "@/server/features/rank-tracking/fixtures/a1PartialRun20261012";
import { runLiveCheck } from "./rankCheckPaths";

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

/** DataForSEO billed the failed task (cost present), status 40101. */
function billedUpstreamFailure() {
  return new DataforseoChargedTaskError(
    A1_FAILURE_MESSAGE,
    {
      path: ["v3", "serp", "google", "organic", "live", "advanced"],
      costUsd: 0.002,
    },
    false,
    "UPSTREAM_UNAVAILABLE",
  );
}

function a1Client() {
  const rankCheck = vi.fn(
    async (input: { keywordId: string; keyword: string }) => {
      const index = A1_KEYWORDS.findIndex((k) => k.id === input.keywordId);
      if (A1_FAILED_INDEXES.has(index)) throw billedUpstreamFailure();
      const position = a1CheckedPosition(index);
      return {
        keywordId: input.keywordId,
        keyword: input.keyword,
        position,
        url: position === null ? null : `https://a1closets.ca/k${index}`,
        serpFeatures: [],
      };
    },
  );
  return { serp: { rankCheck } };
}

type SnapshotRowLike = Record<string, unknown> & {
  trackingKeywordId: string;
  position: number | null;
};

async function runA1LiveCheck() {
  const client = a1Client();
  await runLiveCheck(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- steps run directly through the pgStep mock
    {} as WorkflowStep,
    {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only serp.rankCheck is exercised
      client: client as never,
      keywords: A1_KEYWORDS,
      devices: "mobile",
      serpDepth: 20,
      domain: "a1closets.ca",
      locationCode: 1002451,
      languageCode: "en",
      runId: A1_RUN_ID,
    },
  );
  const rows = mocks.insertSnapshots.mock.calls.flatMap(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- rows are the snapshot insert payloads
    (call) => call[0] as SnapshotRowLike[],
  );
  return { client, rows };
}

describe("JOB-command-165: partial live rank run persistence (12 Oct A1 shape)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.insertSnapshots.mockResolvedValue(undefined);
    mocks.setRunErrorIfEmpty.mockResolvedValue(undefined);
    mocks.updateRun.mockResolvedValue(undefined);
  });

  it("persists every attempted keyword/device: 29 checked rows plus 4 explicit failed rows", async () => {
    const { client, rows } = await runA1LiveCheck();
    expect(client.serp.rankCheck).toHaveBeenCalledTimes(33);
    expect(rows).toHaveLength(33);
  });

  it("marks a failed keyword state=failed with the provider reason, distinct from checked-not-ranked", async () => {
    const { rows } = await runA1LiveCheck();
    for (const failed of A1_FAILED_KEYWORDS) {
      expect(
        rows.find((row) => row.trackingKeywordId === failed.id),
      ).toMatchObject({
        device: "mobile",
        position: null,
        state: "failed",
        failureReason: A1_FAILURE_MESSAGE,
      });
    }
    const checkedNotRanked = rows.filter(
      (row) => row.position === null && row.state !== "failed",
    );
    expect(checkedNotRanked.length).toBeGreaterThan(0);
    for (const row of checkedNotRanked) expect(row.state).toBe("checked");
  });

  it("settles every call, billed failed keywords included, under a stable per-call key and refreshes the run receipt", async () => {
    const { client } = await runA1LiveCheck();
    const keys = client.serp.rankCheck.mock.calls.map(
      (call) =>
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the rankCheck input carries the settlement ref
        (call[0] as unknown as { rankCheckSettlement: { key: string } })
          .rankCheckSettlement.key,
    );
    // One key per call, none reused: the 4 billed failures settle once each.
    expect(new Set(keys).size).toBe(33);
    expect(keys).toContain(
      `run_a1_20261012:live-batch-0:${A1_FAILED_KEYWORDS[0].id}:mobile:0`,
    );
    expect(mocks.refreshRunReceipt).toHaveBeenCalledWith("run_a1_20261012");
    // The run's cost is never patched additively from a batch.
    expect(
      mocks.updateRun.mock.calls.some(
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- updateRun's second argument is the run patch
        (call) => "billedFailureCostUsd" in (call[1] as object),
      ),
    ).toBe(false);
  });
});
