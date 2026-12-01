/**
 * JOB-command-165 t01 reproduction (failing on main by design; t02 fixes).
 * Reading a tracker after a partial run must say which keyword/device failed,
 * carry each result's own checkedAt (no freshness borrowed from the run or
 * another keyword), and report the latest run's coverage as incomplete.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  A1_CHECKED_KEYWORDS,
  A1_FAILED_KEYWORDS,
  A1_FAILURE_MESSAGE,
  A1_KEYWORDS,
  A1_PREVIOUS_CHECKED_AT,
  A1_PREVIOUS_RUN_ID,
  A1_RUN_CHECKED_AT,
  A1_RUN_ID,
} from "@/server/features/rank-tracking/fixtures/a1PartialRun20261012";
import { getLatestResults } from "./rankTrackingResults";

const mocks = vi.hoisted(() => ({
  getConfigById: vi.fn(),
  getKeywordsForConfig: vi.fn(),
  getLatestSnapshotsForKeywords: vi.fn(),
  getSnapshotsBeforeDate: vi.fn(),
  getLatestRunForConfig: vi.fn(),
  getEarliestSnapshotsForKeywords: vi.fn(),
}));

vi.mock(
  "@/server/features/rank-tracking/repositories/RankTrackingRepository",
  () => ({ RankTrackingRepository: mocks }),
);

const snapshot = (
  k: { id: string; keyword: string },
  extra: Record<string, unknown>,
) => ({
  trackingKeywordId: k.id,
  keyword: k.keyword,
  device: "mobile",
  url: null,
  serpFeatures: null,
  ...extra,
});

describe("JOB-command-165: tracker read after a partial run (12 Oct A1 shape)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getConfigById.mockResolvedValue({
      id: "config_a1",
      devices: "mobile",
    });
    mocks.getKeywordsForConfig.mockResolvedValue(
      A1_KEYWORDS.map((k) => ({
        ...k,
        searchVolume: 10,
        keywordDifficulty: 1,
        cpc: 1,
      })),
    );
    // Latest snapshot per keyword/device: 29 from the 12 Oct run, and for the
    // 4 failed keywords their explicit failed rows from the same run.
    mocks.getLatestSnapshotsForKeywords.mockResolvedValue([
      ...A1_CHECKED_KEYWORDS.map((k) =>
        snapshot(k, {
          runId: A1_RUN_ID,
          position: 4,
          checkedAt: A1_RUN_CHECKED_AT,
          state: "checked",
          failureReason: null,
        }),
      ),
      ...A1_FAILED_KEYWORDS.map((k) =>
        snapshot(k, {
          runId: A1_RUN_ID,
          position: null,
          checkedAt: A1_RUN_CHECKED_AT,
          state: "failed",
          failureReason: A1_FAILURE_MESSAGE,
        }),
      ),
    ]);
    mocks.getSnapshotsBeforeDate.mockResolvedValue(
      A1_KEYWORDS.map((k) =>
        snapshot(k, {
          runId: A1_PREVIOUS_RUN_ID,
          position: 6,
          checkedAt: A1_PREVIOUS_CHECKED_AT,
          state: "checked",
          failureReason: null,
        }),
      ),
    );
    mocks.getEarliestSnapshotsForKeywords.mockResolvedValue([]);
    mocks.getLatestRunForConfig.mockResolvedValue({
      id: A1_RUN_ID,
      status: "completed",
      completedAt: A1_RUN_CHECKED_AT,
      keywordsTotal: 33,
      keywordsChecked: 29,
      errorMessage: `Checked 29 of 33 keyword(s): ${A1_FAILURE_MESSAGE}`,
    });
  });

  it("a failed keyword reads as state=failed with its reason, not as a null 'not ranked' position", async () => {
    const { rows } = await getLatestResults("config_a1", "project_a1");
    for (const failed of A1_FAILED_KEYWORDS) {
      expect(
        rows.find((row) => row.trackingKeywordId === failed.id)?.mobile,
      ).toMatchObject({
        position: null,
        state: "failed",
        failureReason: A1_FAILURE_MESSAGE,
      });
    }
    expect(
      rows.find((row) => row.trackingKeywordId === A1_CHECKED_KEYWORDS[0].id)
        ?.mobile,
    ).toMatchObject({ state: "checked" });
  });

  it("every device result carries its own checkedAt; a never-checked device has none", async () => {
    const { rows } = await getLatestResults("config_a1", "project_a1");
    for (const row of rows) {
      expect(row.mobile).toMatchObject({ checkedAt: A1_RUN_CHECKED_AT });
      // The tracker checks mobile only; desktop was never checked this run.
      expect(row.desktop).toMatchObject({
        checkedAt: null,
        state: "not_checked",
      });
    }
  });

  it("the run lists its failed keywords and reports coverage incomplete", async () => {
    const { run } = await getLatestResults("config_a1", "project_a1");
    expect(run).toMatchObject({
      coverage: {
        complete: false,
        keywordsTotal: 33,
        keywordsChecked: 29,
        failedKeywords: A1_FAILED_KEYWORDS.map((k) => ({
          trackingKeywordId: k.id,
          keyword: k.keyword,
          device: "mobile",
        })),
      },
    });
  });
});
