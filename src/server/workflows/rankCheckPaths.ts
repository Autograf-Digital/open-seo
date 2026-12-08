/* eslint-disable max-lines -- the live and queued rank-check paths share their settlement and retry rules (JOB-command-165) */
import type { WorkflowStep } from "cloudflare:workers";
import { RankTrackingRepository } from "@/server/features/rank-tracking/repositories/RankTrackingRepository";
import {
  fetchRankCheckTaskResult,
  MAX_TASKS_PER_POST,
} from "@/server/lib/dataforseo";
import type {
  createDataforseoClient,
  PostedRankCheckTask,
  RankCheckResult,
  RankCheckTaskInput,
} from "@/server/lib/dataforseo";
import { AppError } from "@/server/lib/errors";
import { DataforseoChargedTaskError } from "@/server/lib/dataforseo/envelope";
import type { RankTrackingConfig } from "@/types/schemas/rank-tracking";
import { KEYWORDS_PER_BATCH } from "@/shared/rank-tracking";
import { pgStep } from "@/server/workflows/pgStep";

const SINGLE_ATTEMPT_STEP_CONFIG = {
  retries: { limit: 0, delay: "1 second" as const },
  timeout: "2 minutes" as const,
};

type KeywordEntry = { id: string; keyword: string };
type RankCheckResultWithDevice = RankCheckResult & {
  device: "desktop" | "mobile";
};

function mapResultsToSnapshotRows(
  runId: string,
  results: RankCheckResultWithDevice[],
) {
  return results.map((r) => ({
    runId,
    trackingKeywordId: r.keywordId,
    keyword: r.keyword,
    device: r.device,
    position: r.position,
    url: r.url,
    serpFeatures:
      r.serpFeatures.length > 0 ? JSON.stringify(r.serpFeatures) : null,
    state: "checked" as const,
    failureReason: null,
  }));
}

/** Most retries of one keyword/device inside a run (JOB-command-165). */
export const MAX_IN_RUN_RETRIES = 2;

/**
 * True only when DataForSEO itself answered that this provider-side failure
 * cost nothing: a task-level error carrying its receipt with cost 0. That is
 * the one failure that may be retried or re-run live (JOB-command-165).
 *
 * Everything else is not retried. A billed failure would be paid twice. A
 * timeout, an HTTP 5xx or any UPSTREAM_UNAVAILABLE without a receipt may
 * already have been accepted and billed by DataForSEO, so replaying it could
 * pay for the same keyword twice without knowing. Our own errors (no credits,
 * bad key, validation) would fail again.
 */
function isConfirmedUnbilled(reason: unknown): boolean {
  return (
    reason instanceof DataforseoChargedTaskError &&
    reason.code === "UPSTREAM_UNAVAILABLE" &&
    reason.billing.costUsd === 0
  );
}

/** An upstream failure with no receipt: DataForSEO may have billed it. */
function isPossiblyBilled(reason: unknown): boolean {
  return (
    reason instanceof AppError &&
    reason.code === "UPSTREAM_UNAVAILABLE" &&
    !(reason instanceof DataforseoChargedTaskError)
  );
}

function failureMessage(reason: unknown): string {
  const message =
    (reason instanceof Error ? reason.message : String(reason)).trim() ||
    "Rank check failed";
  return isPossiblyBilled(reason)
    ? `${message} (outcome unknown, possibly billed by DataForSEO; not retried)`
    : message;
}

/** One failed snapshot row: the keyword/device was attempted, not checked. */
function failedSnapshotRow(
  runId: string,
  task: RankCheckTaskInput,
  reason: string,
) {
  return {
    runId,
    trackingKeywordId: task.keywordId,
    keyword: task.keyword,
    device: task.device,
    position: null,
    url: null,
    serpFeatures: null,
    state: "failed" as const,
    failureReason: reason.slice(0, 1000),
  };
}

/** The settlement key of one metered call; stable across step replays. */
function settlementKey(runId: string, ...parts: Array<string | number>) {
  return [runId, ...parts].join(":");
}

interface CheckContext {
  client: ReturnType<typeof createDataforseoClient>;
  keywords: KeywordEntry[];
  devices: RankTrackingConfig["devices"];
  serpDepth: number;
  domain: string;
  locationCode: number;
  languageCode: string;
  locationName?: string;
  runId: string;
}

/** Expand keywords into one task input per keyword/device pair. */
function expandToTaskInputs(
  keywords: KeywordEntry[],
  devices: RankTrackingConfig["devices"],
): RankCheckTaskInput[] {
  const deviceList: Array<"desktop" | "mobile"> =
    devices === "both" ? ["desktop", "mobile"] : [devices];
  return keywords.flatMap((kw) =>
    deviceList.map((device) => ({
      keyword: kw.keyword,
      keywordId: kw.id,
      device,
    })),
  );
}

// ---------------------------------------------------------------------------
// Step bodies. Each runs inside a single step.do: inputs are its parameters,
// the return value is what the workflow engine persists and replays. They must
// not touch any mutable state outside their arguments.
// ---------------------------------------------------------------------------

/**
 * Check keyword/device pairs against the live endpoint and persist one row
 * per attempted pair (JOB-command-165): a result as state=checked, and a call
 * that failed as state=failed with the provider's reason, never as a missing
 * row that later reads as "not ranked". Only a failure DataForSEO confirmed
 * unbilled is retried (at most MAX_IN_RUN_RETRIES times). Each call settles
 * under a key built from the run, `stepName`, keyword/device and attempt, and
 * the run's receipt is then set from its settlement records. This is the last
 * attempt on both paths. Returns the checked count.
 */
async function checkBatchLive(
  ctx: CheckContext,
  tasks: RankCheckTaskInput[],
  stepName: string,
): Promise<number> {
  const callOnce = (task: RankCheckTaskInput, attempt: number) =>
    ctx.client.serp
      .rankCheck({
        keyword: task.keyword,
        keywordId: task.keywordId,
        locationCode: ctx.locationCode,
        languageCode: ctx.languageCode,
        locationName: ctx.locationName,
        device: task.device,
        targetDomain: ctx.domain,
        depth: ctx.serpDepth,
        rankCheckSettlement: {
          runId: ctx.runId,
          key: settlementKey(
            ctx.runId,
            stepName,
            task.keywordId,
            task.device,
            attempt,
          ),
        },
      })
      .then((r) => ({ ...r, device: task.device }));
  const callWithRetry = async (
    task: RankCheckTaskInput,
  ): Promise<RankCheckResultWithDevice> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await callOnce(task, attempt);
      } catch (reason) {
        if (attempt >= MAX_IN_RUN_RETRIES || !isConfirmedUnbilled(reason))
          throw reason;
        console.warn(
          `[rank-check] ${ctx.runId} retry ${attempt + 1}/${MAX_IN_RUN_RETRIES} keyword="${task.keyword}" device=${task.device}`,
        );
      }
    }
  };
  const settled = await Promise.allSettled(tasks.map(callWithRetry));
  const results: RankCheckResultWithDevice[] = [];
  const failures: Array<{ task: RankCheckTaskInput; reason: string }> = [];
  let firstError: string | null = null;
  settled.forEach((outcome, index) => {
    if (outcome.status === "fulfilled") {
      results.push(outcome.value);
      return;
    }
    const reason: unknown = outcome.reason;
    const code = reason instanceof AppError ? reason.code : "UNKNOWN";
    const message = failureMessage(reason);
    firstError ??= message;
    const task = tasks[index];
    failures.push({ task, reason: message });
    // DataForSEO erring on its own side is a provider flake, not our bug: the
    // keyword is stored as failed and finalize names it on the run. Every
    // other rejection (no credits, bad API key) is ours and stays at error.
    const log = code === "UPSTREAM_UNAVAILABLE" ? console.warn : console.error;
    log(
      `[rank-check] ${ctx.runId} live call failed (${code}) keyword="${task.keyword}" device=${task.device}: ${message}`,
    );
  });
  if (firstError) {
    await RankTrackingRepository.setRunErrorIfEmpty(ctx.runId, firstError);
  }
  const rows = [
    ...mapResultsToSnapshotRows(ctx.runId, results),
    ...failures.map(({ task, reason }) =>
      failedSnapshotRow(ctx.runId, task, reason),
    ),
  ];
  if (rows.length > 0) {
    await RankTrackingRepository.insertSnapshots(rows);
  }
  await RankTrackingRepository.refreshRunReceipt(ctx.runId);
  return results.length;
}

/**
 * Check keywords via Live API, parallel devices per keyword, real-time progress.
 * Snapshots are written incrementally after each batch so partial results
 * survive batch failures. ~6s per keyword batch.
 * Billing is handled per-call by the metered client.
 */
export async function runLiveCheck(
  step: WorkflowStep,
  ctx: CheckContext,
): Promise<void> {
  for (let i = 0; i < ctx.keywords.length; i += KEYWORDS_PER_BATCH) {
    const keywordBatch = ctx.keywords.slice(i, i + KEYWORDS_PER_BATCH);
    const batchTasks = expandToTaskInputs(keywordBatch, ctx.devices);
    const batchIndex = Math.floor(i / KEYWORDS_PER_BATCH);
    const keywordsChecked = i + keywordBatch.length;

    const stepName = `live-batch-${batchIndex}`;
    await pgStep(step, stepName, SINGLE_ATTEMPT_STEP_CONFIG, async () => {
      const written = await checkBatchLive(ctx, batchTasks, stepName);
      // Progress for the UI; finalize recounts from the DB anyway.
      await RankTrackingRepository.updateRun(ctx.runId, {
        keywordsChecked,
      });
      return written;
    });
  }
}

// Poll cadence for queued tasks. Standard-priority tasks complete in ~5
// minutes on average, so the first check waits 4 minutes; cumulative waits are
// 4 / 6 / 8 / 10 / 12 / 15 minutes, after which stragglers fall back to the
// live endpoint.
const QUEUED_POLL_INTERVALS = [
  "4 minutes",
  "2 minutes",
  "2 minutes",
  "2 minutes",
  "2 minutes",
  "3 minutes",
] as const;

/** Concurrent task_get requests within a collect step. */
const TASK_GET_CONCURRENCY = 25;

/** Max task_get calls per collect round (bounds one round's fan-out). */
const TASK_GETS_PER_COLLECT = 500;

// Collect steps may issue hundreds of task_get calls, so they get more room
// than SINGLE_ATTEMPT_STEP_CONFIG's 2-minute timeout. Unlike the metered
// steps, retrying is safe and free: task_get isn't charged and snapshot
// inserts are onConflictDoNothing.
const COLLECT_STEP_CONFIG = {
  retries: { limit: 2, delay: "10 seconds" as const },
  timeout: "5 minutes" as const,
};

interface CollectRoundOutcome {
  /** Snapshots written this round. */
  collected: number;
  /** Tasks still in DataForSEO's queue — poll again next round. */
  stillPending: PostedRankCheckTask[];
  /** Tasks DataForSEO failed, with its message (billed at post). */
  failed: Array<PostedRankCheckTask & { message: string }>;
}

/**
 * Fetch results for queued tasks (one free task_get each), persist completed
 * snapshots, and update run progress. Transient task_get failures stay
 * pending for the next round.
 */
async function collectQueuedRound(
  ctx: CheckContext,
  tasks: PostedRankCheckTask[],
): Promise<CollectRoundOutcome> {
  const completed: RankCheckResultWithDevice[] = [];
  const stillPending: PostedRankCheckTask[] = [];
  const failed: CollectRoundOutcome["failed"] = [];
  let firstError: string | null = null;

  for (let i = 0; i < tasks.length; i += TASK_GET_CONCURRENCY) {
    const chunk = tasks.slice(i, i + TASK_GET_CONCURRENCY);
    const settled = await Promise.allSettled(
      chunk.map((task) =>
        fetchRankCheckTaskResult({
          taskId: task.taskId,
          keywordId: task.keywordId,
          keyword: task.keyword,
          targetDomain: ctx.domain,
        }),
      ),
    );
    settled.forEach((result, index) => {
      const task = chunk[index];
      if (result.status === "rejected") {
        // Transient fetch failure — try again next round.
        console.warn(
          `[rank-check] ${ctx.runId} task_get failed:`,
          result.reason,
        );
        stillPending.push(task);
      } else if (result.value.status === "pending") {
        stillPending.push(task);
      } else if (result.value.status === "failed") {
        console.warn(
          `[rank-check] ${ctx.runId} task ${task.taskId} failed: ${result.value.message}`,
        );
        firstError ??= result.value.message;
        failed.push({ ...task, message: result.value.message });
      } else {
        completed.push({ ...result.value.result, device: task.device });
      }
    });
  }

  if (firstError) {
    await RankTrackingRepository.setRunErrorIfEmpty(ctx.runId, firstError);
  }
  if (completed.length > 0) {
    await RankTrackingRepository.insertSnapshots(
      mapResultsToSnapshotRows(ctx.runId, completed),
    );
    // Progress for the UI; finalize recounts from the DB anyway.
    const snapshots = await RankTrackingRepository.getSnapshotsForRun(
      ctx.runId,
    );
    await RankTrackingRepository.updateRun(ctx.runId, {
      keywordsChecked: new Set(
        snapshots
          .filter((s) => s.state !== "failed")
          .map((s) => s.trackingKeywordId),
      ).size,
    });
  }

  return { collected: completed.length, stillPending, failed };
}

/** Per-run accounting for the queued path, in keyword/device task units. */
export interface QueuedCheckStats {
  /** Tasks accepted into DataForSEO's queue. */
  queueTasks: number;
  /** Task results collected from the queue within the polling window. */
  queueCollected: number;
  /** Tasks DataForSEO confirmed unbilled, re-run on the live endpoint. */
  fallbackTasks: number;
  /** Fallback tasks that produced a snapshot. */
  fallbackChecked: number;
  /**
   * Tasks stored as failed without a second attempt because DataForSEO billed
   * them or may have (JOB-command-165): failed or unfinished queued tasks,
   * billed rejections, and posts whose outcome is unknown.
   */
  notRetried: number;
}

/** A keyword/device the queued path will not re-run, with its reason. */
type Unchecked = { task: RankCheckTaskInput; reason: string };

/**
 * Check keywords via DataForSEO's standard task queue (~30% of live cost).
 * Posts every keyword/device pair as a queued task (each post settles under
 * run id + post batch), then polls task_get for ~15 minutes, writing
 * snapshots incrementally as tasks complete.
 *
 * A pair is re-run on the live endpoint only when DataForSEO confirmed it did
 * not bill it: a rejected task whose own reported cost is 0, or a failed post
 * with a cost-0 receipt (JOB-command-165). Every other pair that was not
 * collected is stored as failed with its reason and not re-run, because its
 * queued task was billed or may have been: a task that failed in the queue,
 * one still queued when the window closed, a billed rejection, and a post
 * whose outcome is unknown (timeout, 5xx, no receipt).
 */
export async function runQueuedCheck(
  step: WorkflowStep,
  ctx: CheckContext,
): Promise<QueuedCheckStats> {
  const taskInputs = expandToTaskInputs(ctx.keywords, ctx.devices);

  // Post all tasks to the queue, <=100 per request, one metered step each.
  // A failed chunk must not abort the run: earlier chunks were already
  // charged at DataForSEO, so their results have to be collected.
  let pending: PostedRankCheckTask[] = [];
  const fallback: RankCheckTaskInput[] = [];
  const unchecked: Unchecked[] = [];
  for (let i = 0; i < taskInputs.length; i += MAX_TASKS_PER_POST) {
    const chunk = taskInputs.slice(i, i + MAX_TASKS_PER_POST);
    const postIndex = Math.floor(i / MAX_TASKS_PER_POST);
    const stepName = `post-tasks-${postIndex}`;
    let outcome: Awaited<
      ReturnType<CheckContext["client"]["serp"]["rankCheckTaskPost"]>
    >;
    try {
      outcome = await pgStep(
        step,
        stepName,
        SINGLE_ATTEMPT_STEP_CONFIG,
        async () => {
          try {
            return await ctx.client.serp.rankCheckTaskPost({
              tasks: chunk,
              locationCode: ctx.locationCode,
              languageCode: ctx.languageCode,
              locationName: ctx.locationName,
              depth: ctx.serpDepth,
              targetDomain: ctx.domain,
              rankCheckSettlement: {
                runId: ctx.runId,
                key: settlementKey(ctx.runId, stepName),
              },
            });
          } finally {
            await RankTrackingRepository.refreshRunReceipt(ctx.runId);
          }
        },
      );
    } catch (error) {
      console.warn(`[rank-check] ${ctx.runId} ${stepName} failed:`, error);
      if (isConfirmedUnbilled(error)) {
        fallback.push(...chunk);
      } else {
        const reason = `Queued task post failed: ${failureMessage(error)}`;
        unchecked.push(...chunk.map((task) => ({ task, reason })));
      }
      continue;
    }
    pending.push(...outcome.posted);
    const answered = new Set(
      [...outcome.posted, ...outcome.rejected].map(
        (t) => `${t.keywordId}:${t.device}`,
      ),
    );
    for (const rejected of outcome.rejected) {
      const task = {
        keyword: rejected.keyword,
        keywordId: rejected.keywordId,
        device: rejected.device,
      };
      if (rejected.costUsd === 0) fallback.push(task);
      else
        unchecked.push({
          task,
          reason: `DataForSEO rejected the queued task and billed it: ${rejected.message}`,
        });
    }
    for (const task of chunk) {
      if (!answered.has(`${task.keywordId}:${task.device}`))
        unchecked.push({
          task,
          reason:
            "DataForSEO returned no outcome for the queued task (possibly billed; not retried)",
        });
    }
  }

  const stats: QueuedCheckStats = {
    queueTasks: pending.length,
    queueCollected: 0,
    fallbackTasks: 0,
    fallbackChecked: 0,
    notRetried: 0,
  };

  // Poll until everything is collected or the ~15 minute window closes. A
  // collect failure (past its retries) leaves that round's tasks pending for
  // the next round instead of failing the run; the posted tasks are already
  // paid for.
  for (
    let round = 0;
    round < QUEUED_POLL_INTERVALS.length && pending.length > 0;
    round++
  ) {
    await step.sleep(`wait-${round}`, QUEUED_POLL_INTERVALS[round]);

    // Cap task_gets per round so one collect step stays well inside the
    // per-invocation subrequest limit at the 1000-keyword config ceiling.
    const batch = pending.slice(0, TASK_GETS_PER_COLLECT);
    const overflow = pending.slice(TASK_GETS_PER_COLLECT);

    let outcome: CollectRoundOutcome;
    try {
      outcome = await pgStep(
        step,
        `collect-${round}`,
        COLLECT_STEP_CONFIG,
        () => collectQueuedRound(ctx, batch),
      );
    } catch (error) {
      console.warn(`[rank-check] ${ctx.runId} collect-${round} failed:`, error);
      continue;
    }

    stats.queueCollected += outcome.collected;
    pending = [...outcome.stillPending, ...overflow];
    // A queued task that failed was billed at post: stored as failed, not
    // re-run live (that would be a second charge for the same keyword).
    unchecked.push(
      ...outcome.failed.map(({ message, ...task }) => ({
        task: {
          keyword: task.keyword,
          keywordId: task.keywordId,
          device: task.device,
        },
        reason: `Queued task failed at DataForSEO (billed; not retried): ${message}`,
      })),
    );
  }

  // Still queued when the window closed: billed at post, so not re-run live.
  unchecked.push(
    ...pending.map((task) => ({
      task: {
        keyword: task.keyword,
        keywordId: task.keywordId,
        device: task.device,
      },
      reason:
        "Still queued at DataForSEO when the polling window closed (billed; not re-run live)",
    })),
  );
  stats.notRetried = unchecked.length;
  if (unchecked.length > 0) {
    await pgStep(
      step,
      "record-unchecked",
      SINGLE_ATTEMPT_STEP_CONFIG,
      async () => {
        await RankTrackingRepository.setRunErrorIfEmpty(
          ctx.runId,
          unchecked[0].reason,
        );
        for (let i = 0; i < unchecked.length; i += MAX_TASKS_PER_POST) {
          await RankTrackingRepository.insertSnapshots(
            unchecked
              .slice(i, i + MAX_TASKS_PER_POST)
              .map(({ task, reason }) =>
                failedSnapshotRow(ctx.runId, task, reason),
              ),
          );
        }
        return unchecked.length;
      },
    );
  }

  // Live fallback: only pairs DataForSEO confirmed it did not bill.
  stats.fallbackTasks = fallback.length;
  if (fallback.length === 0) return stats;

  console.log(
    `[rank-check] ${ctx.runId} live fallback for ${fallback.length} unbilled task(s)`,
  );

  for (let i = 0; i < fallback.length; i += KEYWORDS_PER_BATCH) {
    const batch = fallback.slice(i, i + KEYWORDS_PER_BATCH);
    const stepName = `fallback-batch-${Math.floor(i / KEYWORDS_PER_BATCH)}`;

    stats.fallbackChecked += await pgStep(
      step,
      stepName,
      SINGLE_ATTEMPT_STEP_CONFIG,
      () => checkBatchLive(ctx, batch, stepName),
    );
  }

  return stats;
}
