/**
 * JOB-command-165 t01 reproduction (failing on main by design; t02 fixes).
 * Finalize must count only checked rows as checked, list the failed keywords
 * on the run, and report the run's coverage as incomplete.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowStep } from "cloudflare:workers";
import {
  A1_CHECKED_KEYWORDS,
  A1_FAILED_KEYWORDS,
  A1_FAILURE_MESSAGE,
  A1_KEYWORDS,
  A1_RUN_CHECKED_AT,
  A1_RUN_ID,
} from "@/server/features/rank-tracking/fixtures/a1PartialRun20261012";
import { RankCheckWorkflow } from "./RankCheckWorkflow";

const mocks = vi.hoisted(() => ({
  getConfigById: vi.fn(),
  getRunById: vi.fn(),
  getKeywordsForConfig: vi.fn(),
  updateRun: vi.fn(),
  updateConfig: vi.fn(),
  getSnapshotsForRun: vi.fn(),
  refreshRunReceipt: vi.fn(),
  autumnCheck: vi.fn(),
  createDataforseoClient: vi.fn(),
  runLiveCheck: vi.fn(),
  failRunIfActive: vi.fn(),
  captureServerEvent: vi.fn(),
  isHostedServerAuthMode: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({ WorkflowEntrypoint: vi.fn() }));
vi.mock("cloudflare:workflows", () => ({
  NonRetryableError: class extends Error {},
}));
vi.mock("@/db", () => ({ withPgClient: (fn: () => unknown) => fn() }));
vi.mock(
  "@/server/features/rank-tracking/repositories/RankTrackingRepository",
  () => ({ RankTrackingRepository: mocks }),
);
vi.mock("@/server/features/rank-tracking/services/rankCheckRunGuards", () => ({
  failRunIfActive: mocks.failRunIfActive,
}));
vi.mock("@/server/workflows/rankCheckPaths", () => ({
  runLiveCheck: mocks.runLiveCheck,
  runQueuedCheck: vi.fn(),
}));
vi.mock("@/server/workflows/pgStep", () => ({
  pgStep: (_s: unknown, _n: string, _c: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/server/lib/dataforseo", () => ({
  createDataforseoClient: mocks.createDataforseoClient,
}));
vi.mock("@/server/lib/posthog", () => ({
  captureServerEvent: mocks.captureServerEvent,
}));
vi.mock("@/server/billing/autumn", () => ({
  autumn: { check: mocks.autumnCheck },
}));
vi.mock("@/server/lib/runtime-env", () => ({
  isHostedServerAuthMode: mocks.isHostedServerAuthMode,
}));

/** What the run's snapshots look like once failures are persisted explicitly. */
const snapshots = [
  ...A1_CHECKED_KEYWORDS.map((k) => ({
    runId: A1_RUN_ID,
    trackingKeywordId: k.id,
    keyword: k.keyword,
    device: "mobile",
    position: 5,
    url: "https://a1closets.ca/",
    serpFeatures: null,
    checkedAt: A1_RUN_CHECKED_AT,
    state: "checked",
    failureReason: null,
  })),
  ...A1_FAILED_KEYWORDS.map((k) => ({
    runId: A1_RUN_ID,
    trackingKeywordId: k.id,
    keyword: k.keyword,
    device: "mobile",
    position: null,
    url: null,
    serpFeatures: null,
    checkedAt: A1_RUN_CHECKED_AT,
    state: "failed",
    failureReason: A1_FAILURE_MESSAGE,
  })),
];

async function finalizeA1Run() {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the mocked base class does not inspect Worker constructor context
  const workflow = new RankCheckWorkflow({} as ExecutionContext, {} as Env);
  await workflow.run(
    {
      instanceId: A1_RUN_ID,
      timestamp: new Date(),
      payload: {
        runId: A1_RUN_ID,
        configId: "config_a1",
        projectId: "project_a1",
        billingCustomer: {
          userId: "u",
          userEmail: "u@example.com",
          organizationId: "org",
          projectId: "project_a1",
        },
        domain: "a1closets.ca",
        locationCode: 1002451,
        languageCode: "en",
        devices: "mobile",
        serpDepth: 20,
        trigger: "manual",
      },
    },
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- steps run directly through the pgStep mock
    {} as WorkflowStep,
  );
  const final = mocks.updateRun.mock.calls
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- updateRun's second argument is the run patch
    .map((call) => call[1] as Record<string, unknown>)
    .filter(
      (patch) => patch.status === "completed" || patch.status === "failed",
    )
    .at(-1);
  return final;
}

describe("JOB-command-165: partial rank run finalization (12 Oct A1 shape)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getConfigById.mockResolvedValue({ isActive: true });
    mocks.getRunById.mockResolvedValue({
      id: A1_RUN_ID,
      status: "running",
      keywordsTotal: 33,
      errorMessage: A1_FAILURE_MESSAGE,
    });
    mocks.getKeywordsForConfig.mockResolvedValue(A1_KEYWORDS);
    mocks.getSnapshotsForRun.mockResolvedValue(snapshots);
    mocks.updateRun.mockResolvedValue(undefined);
    mocks.isHostedServerAuthMode.mockResolvedValue(false);
    mocks.runLiveCheck.mockResolvedValue(undefined);
  });

  it("counts only checked keywords as checked (29 of 33), not failed rows", async () => {
    const final = await finalizeA1Run();
    expect(final).toMatchObject({
      status: "completed",
      keywordsChecked: 29,
      errorMessage: `Checked 29 of 33 keyword(s): ${A1_FAILURE_MESSAGE}`,
    });
  });

  it("lists the failed keywords on the run and marks coverage incomplete", async () => {
    const final = await finalizeA1Run();
    expect(final).toMatchObject({
      coverageComplete: false,
      failedKeywords: A1_FAILED_KEYWORDS.map((k) => ({
        trackingKeywordId: k.id,
        keyword: k.keyword,
        device: "mobile",
        reason: A1_FAILURE_MESSAGE,
      })),
    });
  });
});
