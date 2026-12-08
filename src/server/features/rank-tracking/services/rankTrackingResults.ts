import { RankTrackingRepository } from "@/server/features/rank-tracking/repositories/RankTrackingRepository";
import { toSqliteTimestamp } from "@/server/features/rank-tracking/rankTrackingTimestamps";
import { AppError } from "@/server/lib/errors";
import type { ComparePeriod } from "@/types/schemas/rank-tracking";
import type {
  RankTrackingDeviceResult,
  RankTrackingRow,
  RankTrackingRunCoverage,
} from "@/types/schemas/rank-tracking";

type SnapshotRow = Awaited<
  ReturnType<typeof RankTrackingRepository.getLatestSnapshotsForKeywords>
>[0];

const PERIOD_DAYS: Record<ComparePeriod, number> = {
  "1d": 1,
  "7d": 7,
  "30d": 30,
  "90d": 90,
};

export async function getLatestResults(
  configId: string,
  projectId: string,
  comparePeriod: ComparePeriod = "7d",
): Promise<{
  rows: RankTrackingRow[];
  run: {
    id: string;
    lastCheckedAt: string | null;
    completedAt: string | null;
    status: "pending" | "running" | "completed" | "failed";
    errorMessage: string | null;
    coverage: RankTrackingRunCoverage;
  } | null;
}> {
  const days = PERIOD_DAYS[comparePeriod];
  const targetDate = toSqliteTimestamp(
    new Date(Date.now() - days * 24 * 60 * 60 * 1000),
  );

  // All four reads key off the inputs alone, so run them in one parallel round
  // trip instead of four sequential ones — this endpoint is hot and the DB may
  // be a continent away. The project-scoped config lookup doubles as the
  // authorization gate for the configId-keyed reads racing alongside it: when
  // config is null, throw without returning anything from the other reads.
  const [
    config,
    activeKeywords,
    currentSnapshots,
    comparisonSnapshots,
    latestRun,
  ] = await Promise.all([
    RankTrackingRepository.getConfigById({ configId, projectId }),
    RankTrackingRepository.getKeywordsForConfig(configId),
    // Latest snapshot per keyword per device (across all completed runs)
    RankTrackingRepository.getLatestSnapshotsForKeywords(configId),
    // Comparison snapshots from before the target date
    RankTrackingRepository.getSnapshotsBeforeDate(configId, targetDate),
    RankTrackingRepository.getLatestRunForConfig(configId),
  ]);
  if (!config) {
    throw new AppError("INTERNAL_ERROR", "Rank tracking config not found");
  }

  // A failed snapshot has no position, so it is never a comparison baseline
  // (JOB-command-165).
  const previousPositions = new Map<string, number | null>();
  for (const snap of comparisonSnapshots) {
    if (snap.state === "failed") continue;
    previousPositions.set(
      `${snap.trackingKeywordId}:${snap.device}`,
      snap.position,
    );
  }

  // Fallback: for keyword+device combos with no comparison snapshot before
  // the target date, use the earliest available snapshot as a baseline.
  const missingKeywordIds: string[] = [];
  for (const snap of currentSnapshots) {
    const key = `${snap.trackingKeywordId}:${snap.device}`;
    if (!previousPositions.has(key)) {
      missingKeywordIds.push(snap.trackingKeywordId);
    }
  }

  if (missingKeywordIds.length > 0) {
    const uniqueMissingIds = [...new Set(missingKeywordIds)];
    const earliestSnapshots =
      await RankTrackingRepository.getEarliestSnapshotsForKeywords(
        configId,
        uniqueMissingIds,
      );
    for (const snap of earliestSnapshots) {
      const key = `${snap.trackingKeywordId}:${snap.device}`;
      if (snap.state === "failed") continue;
      if (!previousPositions.has(key)) {
        previousPositions.set(key, snap.position);
      }
    }
  }

  // Build result rows
  const rows = new Map<string, RankTrackingRow>(
    activeKeywords.map((keyword) => [
      keyword.id,
      {
        trackingKeywordId: keyword.id,
        keyword: keyword.keyword,
        matchCase: keyword.matchCase,
        searchVolume: keyword.searchVolume,
        keywordDifficulty: keyword.keywordDifficulty,
        cpc: keyword.cpc,
        desktop: createEmptyDeviceResult(
          previousPositions.get(`${keyword.id}:desktop`) ?? null,
        ),
        mobile: createEmptyDeviceResult(
          previousPositions.get(`${keyword.id}:mobile`) ?? null,
        ),
      },
    ]),
  );

  // Freshness comes from the newest snapshot regardless of which run wrote
  // it, so a newer failed run doesn't erase the date of the results shown.
  let latestStartedAt: string | null = null;

  for (const snapshot of currentSnapshots) {
    const row = rows.get(snapshot.trackingKeywordId);
    if (!row) continue;
    row[snapshot.device] = toDeviceResult(
      snapshot,
      previousPositions.get(
        `${snapshot.trackingKeywordId}:${snapshot.device}`,
      ) ?? null,
    );

    if (
      snapshot.state !== "failed" &&
      (!latestStartedAt || snapshot.checkedAt > latestStartedAt)
    ) {
      latestStartedAt = snapshot.checkedAt;
    }
  }

  return {
    rows: [...rows.values()],
    run: latestRun
      ? {
          id: latestRun.id,
          // Snapshot-derived: a run that saved zero snapshots leaves this
          // null even though it finished, so read completedAt for the run.
          lastCheckedAt: latestStartedAt,
          completedAt: latestRun.completedAt,
          status: latestRun.status,
          errorMessage: latestRun.errorMessage,
          coverage: runCoverage(latestRun, currentSnapshots),
        }
      : null,
  };
}

type LatestRun = NonNullable<
  Awaited<ReturnType<typeof RankTrackingRepository.getLatestRunForConfig>>
>;

/**
 * The latest run's coverage. Failed keywords come from the run's own list
 * and, for runs finalized without one, from that run's failed rows. A run is
 * complete only when it says so, or (older runs) when it checked every
 * keyword and nothing of it failed.
 */
function runCoverage(
  run: Pick<LatestRun, "id" | "keywordsTotal" | "keywordsChecked"> &
    Partial<
      Pick<
        LatestRun,
        | "status"
        | "failedKeywords"
        | "coverageComplete"
        | "billedFailureCostUsd"
        | "providerCostUsd"
        | "providerCalls"
      >
    >,
  snapshots: SnapshotRow[],
): RankTrackingRunCoverage {
  const failed = new Map<
    string,
    RankTrackingRunCoverage["failedKeywords"][0]
  >();
  for (const item of run.failedKeywords ?? []) {
    failed.set(`${item.trackingKeywordId}:${item.device}`, item);
  }
  for (const snap of snapshots) {
    if (snap.runId !== run.id || snap.state !== "failed") continue;
    const key = `${snap.trackingKeywordId}:${snap.device}`;
    if (!failed.has(key)) {
      failed.set(key, {
        trackingKeywordId: snap.trackingKeywordId,
        keyword: snap.keyword,
        device: snap.device,
        reason: snap.failureReason ?? "Rank check failed",
      });
    }
  }
  const failedKeywords = [...failed.values()];
  const complete =
    run.coverageComplete ??
    (failedKeywords.length === 0 &&
      run.keywordsTotal > 0 &&
      run.keywordsChecked >= run.keywordsTotal);
  return {
    complete: complete && failedKeywords.length === 0,
    keywordsTotal: run.keywordsTotal,
    keywordsChecked: run.keywordsChecked,
    failedKeywords,
    billedFailureCostUsd: run.billedFailureCostUsd ?? null,
    receipt: runReceipt(run),
  };
}

/**
 * The run's DataForSEO receipt (JOB-command-165), set from its settlement
 * records. Null for runs that recorded none (older runs). `final` is true
 * once the run has finished, so a reader settles only a final receipt.
 */
function runReceipt(
  run: Partial<
    Pick<
      LatestRun,
      "status" | "providerCostUsd" | "providerCalls" | "billedFailureCostUsd"
    >
  >,
): RankTrackingRunCoverage["receipt"] {
  if (run.providerCostUsd == null || run.providerCalls == null) return null;
  return {
    costUsd: run.providerCostUsd,
    calls: run.providerCalls,
    billedFailureCostUsd: run.billedFailureCostUsd ?? 0,
    final: run.status === "completed" || run.status === "failed",
  };
}

function parseSerpFeatures(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string");
    }
  } catch {
    // ignore
  }
  return [];
}

function createEmptyDeviceResult(
  previousPosition: number | null,
): RankTrackingDeviceResult {
  return {
    position: null,
    previousPosition,
    rankingUrl: null,
    serpFeatures: [],
    state: "not_checked",
    failureReason: null,
    checkedAt: null,
  };
}

function toDeviceResult(
  snapshot: SnapshotRow,
  previousPosition: number | null,
): RankTrackingDeviceResult {
  const failed = snapshot.state === "failed";
  return {
    position: failed ? null : snapshot.position,
    previousPosition,
    rankingUrl: failed ? null : snapshot.url,
    serpFeatures: failed ? [] : parseSerpFeatures(snapshot.serpFeatures),
    // Rows from before JOB-command-165 have no state; only successful checks
    // were stored then.
    state: failed ? "failed" : "checked",
    failureReason: failed
      ? (snapshot.failureReason ?? "Rank check failed")
      : null,
    // A failed row's timestamp is when the attempt was stored, not a check
    // (JOB-command-165): nothing was checked, so there is no check time.
    checkedAt: failed ? null : snapshot.checkedAt,
  };
}
