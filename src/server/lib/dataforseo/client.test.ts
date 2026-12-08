/* eslint-disable max-lines */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTUMN_SEO_DATA_BALANCE_FEATURE_ID,
  AUTUMN_SEO_DATA_CREDITS_PER_USD,
  AUTUMN_SEO_DATA_TOPUP_BALANCE_FEATURE_ID,
  SEO_DATA_COST_MARKUP,
} from "@/shared/billing";

interface TrackCallArg {
  customerId: string;
  featureId: string;
  value: number;
  properties?: { balanceFeatureId: string };
}

const { checkMock, trackMock, getOrCreateMock, isHostedServerAuthModeMock } =
  vi.hoisted(() => ({
    checkMock: vi.fn(),
    trackMock: vi.fn<(arg: TrackCallArg) => void>(),
    getOrCreateMock: vi.fn(),
    isHostedServerAuthModeMock: vi.fn(),
  }));

vi.mock("cloudflare:workers", () => ({
  waitUntil: vi.fn(),
}));

vi.mock("@/server/billing/autumn", () => ({
  autumn: {
    check: checkMock,
    track: trackMock,
  },
  AUTUMN_TRACK_RETRY_OPTIONS: {},
}));

// Keep the real subscription module (its assertUsageCreditsAvailable calls the
// mocked autumn.check) and only stub the customer lookup, so the balance-assert
// logic stays exercised through these tests after it moved out of client.ts.
vi.mock("@/server/billing/subscription", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getOrCreateOrganizationCustomer: getOrCreateMock,
  };
});

// In-memory settlement table (JOB-command-165): same contract as
// settlementQueries.ts (insert-if-absent, conditional leg transitions).
type StoredSettlement = {
  key: string;
  runId: string;
  costUsd: number;
  billedFailure: boolean;
  totalCostCredits: number;
  monthlyCredits: number;
  topupCredits: number;
  monthlyState: string;
  topupState: string;
};
const settlementStore = vi.hoisted(() => new Map<string, StoredSettlement>());
vi.mock(
  "@/server/features/rank-tracking/repositories/settlementQueries",
  () => ({
    insertSettlementIfAbsent: async (row: StoredSettlement) => {
      if (!settlementStore.has(row.key))
        settlementStore.set(row.key, { ...row });
      return { ...settlementStore.get(row.key)! };
    },
    getSettlement: async (key: string) => {
      const row = settlementStore.get(key);
      return row ? { ...row } : null;
    },
    transitionSettlementLeg: async (
      key: string,
      balance: "monthly" | "topup",
      from: string,
      to: string,
    ) => {
      const row = settlementStore.get(key);
      const field = balance === "monthly" ? "monthlyState" : "topupState";
      if (!row || row[field] !== from) return false;
      row[field] = to;
      return true;
    },
  }),
);

vi.mock("@/server/lib/runtime-env", () => ({
  isHostedServerAuthMode: isHostedServerAuthModeMock,
}));

vi.mock("@/server/lib/posthog", () => ({
  captureServerEvent: vi.fn(),
}));

// Mock every section module the client wraps so meterDataforseoCall's
// `execute()` resolves to a controllable fixture.
vi.mock("@/server/lib/dataforseo/labs", () => ({
  fetchRelatedKeywords: vi.fn(),
  fetchKeywordSuggestions: vi.fn(),
  fetchKeywordIdeas: vi.fn(),
  fetchDomainRankOverview: vi.fn(),
  fetchRankedKeywords: vi.fn(),
  fetchRelevantPages: vi.fn(),
  fetchKeywordOverview: vi.fn(),
  fetchSerpCompetitors: vi.fn(),
}));
vi.mock("@/server/lib/dataforseo/serp", () => ({
  fetchLiveSerp: vi.fn(),
  fetchRankCheckSerp: vi.fn(),
  postRankCheckTasks: vi.fn(),
  fetchLocalSerp: vi.fn(),
}));
vi.mock("@/server/lib/dataforseo/business", () => ({
  fetchBusinessListingsSearch: vi.fn(),
  fetchQuestionsAnswers: vi.fn(),
  fetchMyBusinessInfo: vi.fn(),
  postGoogleReviewsTask: vi.fn(),
  postMyBusinessUpdatesTask: vi.fn(),
}));
vi.mock("@/server/lib/dataforseo/google-ads", () => ({
  fetchAdsKeywordIdeas: vi.fn(),
  fetchAdsSearchVolume: vi.fn(),
}));
vi.mock("@/server/lib/dataforseo/backlinks", () => ({
  fetchBacklinksSummary: vi.fn(),
  fetchBacklinksRows: vi.fn(),
  fetchReferringDomains: vi.fn(),
  fetchDomainPagesSummary: vi.fn(),
  fetchBacklinksHistory: vi.fn(),
}));
vi.mock("@/server/lib/dataforseo/lighthouse", () => ({
  fetchLighthouseResult: vi.fn(),
}));
vi.mock("@/server/lib/dataforseo/ai", () => ({
  fetchLlmMentionsSearch: vi.fn(),
  fetchLlmAggregatedMetrics: vi.fn(),
  fetchLlmTopPages: vi.fn(),
  fetchLlmCrossAggregatedMetrics: vi.fn(),
  fetchLlmResponse: vi.fn(),
}));

import {
  createDataforseoClient,
  mapDataforseoPathToCreditFeature,
} from "@/server/lib/dataforseo/client";
import { DataforseoChargedTaskError } from "@/server/lib/dataforseo/envelope";
import { fetchBacklinksSummary } from "@/server/lib/dataforseo/backlinks";
import { fetchRankCheckSerp } from "@/server/lib/dataforseo/serp";

const billingCustomer = {
  organizationId: "org_123",
  userId: "user_123",
  userEmail: "alice@example.com",
};

const backlinksInput = {
  target: "example.com",
};

function setupHostedMode() {
  isHostedServerAuthModeMock.mockResolvedValue(true);
  getOrCreateMock.mockResolvedValue({ id: "org_123" });
}

function mockBalances(monthly: number, topup: number) {
  checkMock.mockImplementation(async (args: { featureId: string }) => {
    if (args.featureId === AUTUMN_SEO_DATA_BALANCE_FEATURE_ID) {
      return { allowed: true, balance: { remaining: monthly } };
    }
    if (args.featureId === AUTUMN_SEO_DATA_TOPUP_BALANCE_FEATURE_ID) {
      return { allowed: true, balance: { remaining: topup } };
    }
    return { allowed: false, balance: null };
  });
}

function mockDataforseoResult(costUsd: number) {
  vi.mocked(fetchBacklinksSummary).mockResolvedValue({
    data: { rank: 42 },
    billing: { costUsd, path: ["backlinks", "summary"] },
  });
}

describe("meterDataforseoCall with split balances", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("skips billing in non-hosted mode", async () => {
    isHostedServerAuthModeMock.mockResolvedValue(false);
    mockDataforseoResult(0.05);

    const client = createDataforseoClient(billingCustomer);
    const result = await client.backlinks.summary(backlinksInput);

    expect(result).toEqual({ rank: 42 });
    expect(checkMock).not.toHaveBeenCalled();
    expect(trackMock).not.toHaveBeenCalled();
  });

  it("checks both monthly and topup balances in parallel", async () => {
    setupHostedMode();
    mockBalances(5000, 3000);
    mockDataforseoResult(0.05);

    const client = createDataforseoClient(billingCustomer);
    await client.backlinks.summary(backlinksInput);

    expect(checkMock).toHaveBeenCalledTimes(2);
    expect(checkMock).toHaveBeenCalledWith({
      customerId: "org_123",
      featureId: AUTUMN_SEO_DATA_BALANCE_FEATURE_ID,
    });
    expect(checkMock).toHaveBeenCalledWith({
      customerId: "org_123",
      featureId: AUTUMN_SEO_DATA_TOPUP_BALANCE_FEATURE_ID,
    });
  });

  const RAW_COST = 0.05;
  const EXPECTED_CREDITS = Math.ceil(
    RAW_COST * SEO_DATA_COST_MARKUP * AUTUMN_SEO_DATA_CREDITS_PER_USD,
  );

  it("deducts entirely from monthly when monthly has enough", async () => {
    setupHostedMode();
    mockBalances(5000, 3000);
    mockDataforseoResult(RAW_COST);

    const client = createDataforseoClient(billingCustomer);
    await client.backlinks.summary(backlinksInput);

    expect(trackMock).toHaveBeenCalledTimes(1);
    expect(trackMock).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: "org_123",
        featureId: AUTUMN_SEO_DATA_BALANCE_FEATURE_ID,
        value: EXPECTED_CREDITS,
      }),
      expect.anything(),
    );
  });

  it("deducts entirely from topup when monthly is empty", async () => {
    setupHostedMode();
    mockBalances(0, 5000);
    mockDataforseoResult(RAW_COST);

    const client = createDataforseoClient(billingCustomer);
    await client.backlinks.summary(backlinksInput);

    expect(trackMock).toHaveBeenCalledTimes(1);
    expect(trackMock).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: "org_123",
        featureId: AUTUMN_SEO_DATA_TOPUP_BALANCE_FEATURE_ID,
        value: EXPECTED_CREDITS,
      }),
      expect.anything(),
    );
  });

  it("splits deduction across monthly and topup when monthly is partially sufficient", async () => {
    setupHostedMode();
    const monthlyAvailable = 30;
    mockBalances(monthlyAvailable, 5000);
    mockDataforseoResult(RAW_COST);

    const client = createDataforseoClient(billingCustomer);
    await client.backlinks.summary(backlinksInput);

    expect(trackMock).toHaveBeenCalledTimes(2);
    expect(trackMock).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: "org_123",
        featureId: AUTUMN_SEO_DATA_BALANCE_FEATURE_ID,
        value: monthlyAvailable,
      }),
      expect.anything(),
    );
    expect(trackMock).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: "org_123",
        featureId: AUTUMN_SEO_DATA_TOPUP_BALANCE_FEATURE_ID,
        value: EXPECTED_CREDITS - monthlyAvailable,
      }),
      expect.anything(),
    );
  });

  it("throws INSUFFICIENT_CREDITS when both balances are exactly zero", async () => {
    setupHostedMode();
    mockBalances(0, 0);
    mockDataforseoResult(0.05);

    const client = createDataforseoClient(billingCustomer);
    await expect(
      client.backlinks.summary(backlinksInput),
    ).rejects.toMatchObject({ code: "INSUFFICIENT_CREDITS" });

    expect(trackMock).not.toHaveBeenCalled();
  });

  it("meters charged DataForSEO task errors before rethrowing", async () => {
    setupHostedMode();
    mockBalances(5000, 3000);
    vi.mocked(fetchBacklinksSummary).mockRejectedValue(
      new DataforseoChargedTaskError("DataForSEO task failed", {
        costUsd: RAW_COST,
        path: ["v3", "backlinks", "summary", "live"],
      }),
    );

    const client = createDataforseoClient(billingCustomer);
    await expect(client.backlinks.summary(backlinksInput)).rejects.toThrow(
      "DataForSEO task failed",
    );

    expect(trackMock).toHaveBeenCalledTimes(1);
    expect(trackMock).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: "org_123",
        featureId: AUTUMN_SEO_DATA_BALANCE_FEATURE_ID,
        value: EXPECTED_CREDITS,
      }),
      expect.anything(),
    );
  });

  it("skips the charge for an unbilled invalid-field failure and rethrows VALIDATION_ERROR", async () => {
    setupHostedMode();
    mockBalances(5000, 3000);
    vi.mocked(fetchBacklinksSummary).mockRejectedValue(
      new DataforseoChargedTaskError(
        "Invalid Field: 'target'.",
        { costUsd: 0, path: ["v3", "backlinks", "summary", "live"] },
        true,
      ),
    );

    const client = createDataforseoClient(billingCustomer);
    await expect(
      client.backlinks.summary(backlinksInput),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    expect(trackMock).not.toHaveBeenCalled();
  });

  it("still meters an invalid-field failure that DataForSEO actually billed", async () => {
    setupHostedMode();
    mockBalances(5000, 3000);
    vi.mocked(fetchBacklinksSummary).mockRejectedValue(
      new DataforseoChargedTaskError(
        "Invalid Field: 'target'.",
        { costUsd: RAW_COST, path: ["v3", "backlinks", "summary", "live"] },
        true,
      ),
    );

    const client = createDataforseoClient(billingCustomer);
    await expect(client.backlinks.summary(backlinksInput)).rejects.toThrow(
      "Invalid Field: 'target'.",
    );

    expect(trackMock).toHaveBeenCalledTimes(1);
    expect(trackMock).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: "org_123",
        featureId: AUTUMN_SEO_DATA_BALANCE_FEATURE_ID,
        value: EXPECTED_CREDITS,
      }),
      expect.anything(),
    );
  });

  it("includes balanceFeatureId in track properties", async () => {
    setupHostedMode();
    mockBalances(30, 5000);
    mockDataforseoResult(0.05);

    const client = createDataforseoClient(billingCustomer);
    await client.backlinks.summary(backlinksInput);

    const monthlyCall = trackMock.mock.calls.find(
      ([arg]) => arg.featureId === AUTUMN_SEO_DATA_BALANCE_FEATURE_ID,
    );
    const topupCall = trackMock.mock.calls.find(
      ([arg]) => arg.featureId === AUTUMN_SEO_DATA_TOPUP_BALANCE_FEATURE_ID,
    );

    expect(monthlyCall![0].properties?.balanceFeatureId).toBe(
      AUTUMN_SEO_DATA_BALANCE_FEATURE_ID,
    );
    expect(topupCall![0].properties?.balanceFeatureId).toBe(
      AUTUMN_SEO_DATA_TOPUP_BALANCE_FEATURE_ID,
    );
  });
});

describe("mapDataforseoPathToCreditFeature", () => {
  it("maps real keyword research paths", () => {
    expect(
      mapDataforseoPathToCreditFeature([
        "v3",
        "dataforseo_labs",
        "google",
        "related_keywords",
        "live",
      ]),
    ).toBe("keyword_research");
    expect(
      mapDataforseoPathToCreditFeature([
        "v3",
        "dataforseo_labs",
        "google",
        "keyword_suggestions",
        "live",
      ]),
    ).toBe("keyword_research");
  });

  it("maps real serp paths", () => {
    expect(
      mapDataforseoPathToCreditFeature([
        "v3",
        "serp",
        "google",
        "organic",
        "live",
        "regular",
      ]),
    ).toBe("keyword_research");
  });

  it("maps real domain paths", () => {
    expect(
      mapDataforseoPathToCreditFeature([
        "v3",
        "dataforseo_labs",
        "google",
        "domain_rank_overview",
        "live",
      ]),
    ).toBe("domain_overview");
    expect(
      mapDataforseoPathToCreditFeature([
        "v3",
        "dataforseo_labs",
        "google",
        "ranked_keywords",
        "live",
      ]),
    ).toBe("domain_overview");
    expect(
      mapDataforseoPathToCreditFeature([
        "v3",
        "dataforseo_labs",
        "google",
        "relevant_pages",
        "live",
      ]),
    ).toBe("domain_overview");
  });

  it("maps real backlinks paths", () => {
    expect(
      mapDataforseoPathToCreditFeature(["v3", "backlinks", "summary", "live"]),
    ).toBe("backlinks");
    expect(mapDataforseoPathToCreditFeature(["backlinks", "summary"])).toBe(
      "backlinks",
    );
    expect(
      mapDataforseoPathToCreditFeature([
        "v3",
        "backlinks",
        "referring_domains",
        "live",
      ]),
    ).toBe("backlinks");
  });

  it("maps real lighthouse/on_page paths to site_audit", () => {
    expect(
      mapDataforseoPathToCreditFeature([
        "v3",
        "on_page",
        "lighthouse",
        "live",
        "json",
      ]),
    ).toBe("site_audit");
  });

  it("maps ai_optimization llm_mentions paths to ai_citations", () => {
    expect(
      mapDataforseoPathToCreditFeature([
        "v3",
        "ai_optimization",
        "llm_mentions",
        "search",
        "live",
      ]),
    ).toBe("ai_citations");
    expect(
      mapDataforseoPathToCreditFeature([
        "v3",
        "ai_optimization",
        "llm_mentions",
        "aggregated_metrics",
        "live",
      ]),
    ).toBe("ai_citations");
    expect(
      mapDataforseoPathToCreditFeature([
        "v3",
        "ai_optimization",
        "llm_mentions",
        "top_pages",
        "live",
      ]),
    ).toBe("ai_citations");
  });

  it("maps ai_optimization provider llm_responses paths to ai_prompt_responses", () => {
    for (const provider of ["chat_gpt", "claude", "gemini", "perplexity"]) {
      expect(
        mapDataforseoPathToCreditFeature([
          "v3",
          "ai_optimization",
          provider,
          "llm_responses",
          "live",
        ]),
      ).toBe("ai_prompt_responses");
    }
  });

  it("maps local and supporting paths to the intended credit features", () => {
    expect(
      mapDataforseoPathToCreditFeature([
        "v3",
        "business_data",
        "business_listings",
        "search",
        "live",
      ]),
    ).toBe("local_seo");
    expect(
      mapDataforseoPathToCreditFeature([
        "v3",
        "serp",
        "google",
        "local_finder",
        "live",
        "advanced",
      ]),
    ).toBe("local_seo");
    expect(
      mapDataforseoPathToCreditFeature([
        "v3",
        "serp",
        "google",
        "maps",
        "live",
        "advanced",
      ]),
    ).toBe("local_seo");
    expect(
      mapDataforseoPathToCreditFeature([
        "v3",
        "keywords_data",
        "google_ads",
        "search_volume",
        "live",
      ]),
    ).toBe("keyword_research");
  });
});

// ---------------------------------------------------------------------------
// JOB-command-165: idempotent rank-check settlement.
// ---------------------------------------------------------------------------

const COST = 0.002;
const CREDITS = Math.ceil(
  (Math.round(COST * SEO_DATA_COST_MARKUP * 1e6) / 1e6) *
    AUTUMN_SEO_DATA_CREDITS_PER_USD,
);
const rankResult = (costUsd: number) => ({
  data: {
    keywordId: "kw_1",
    keyword: "custom closets",
    position: 3,
    url: "https://a1closets.ca/",
    serpFeatures: [],
  },
  billing: {
    costUsd,
    path: ["v3", "serp", "google", "organic", "live", "advanced"],
  },
});

describe("CONTRACT: rank-check calls settle idempotently by settlement key", () => {
  const RUN = "run_settle";
  const KEY = `${RUN}:live-batch-0:kw_1:mobile:0`;
  const rankInput = {
    keyword: "custom closets",
    keywordId: "kw_1",
    locationCode: 2124,
    languageCode: "en",
    device: "mobile" as const,
    targetDomain: "a1closets.ca",
    depth: 20,
    rankCheckSettlement: { runId: RUN, key: KEY },
  };
  beforeEach(() => {
    vi.clearAllMocks();
    settlementStore.clear();
    setupHostedMode();
    mockBalances(5000, 0);
  });

  it("writes the settlement record before the debit and passes the key on the debit", async () => {
    let recordAtDebit: StoredSettlement | undefined;
    trackMock.mockImplementation(() => {
      recordAtDebit = { ...settlementStore.get(KEY)! };
    });
    vi.mocked(fetchRankCheckSerp).mockResolvedValue(rankResult(COST));
    await createDataforseoClient(billingCustomer).serp.rankCheck(rankInput);

    expect(recordAtDebit).toMatchObject({
      key: KEY,
      runId: RUN,
      costUsd: COST,
      monthlyCredits: CREDITS,
      monthlyState: "attempting",
    });
    expect(trackMock).toHaveBeenCalledTimes(1);
    expect(trackMock).toHaveBeenCalledWith(
      expect.objectContaining({
        featureId: AUTUMN_SEO_DATA_BALANCE_FEATURE_ID,
        value: CREDITS,
      }),
      expect.anything(),
    );
    expect(trackMock.mock.calls[0][0].properties).toMatchObject({
      settlementKey: `${KEY}:monthly`,
      rankCheckRunId: RUN,
    });
    expect(settlementStore.get(KEY)).toMatchObject({ monthlyState: "done" });
  });

  it("a replay of the same call (same key) never debits again", async () => {
    vi.mocked(fetchRankCheckSerp).mockResolvedValue(rankResult(COST));
    const client = createDataforseoClient(billingCustomer);
    await client.serp.rankCheck(rankInput);
    await client.serp.rankCheck(rankInput);
    expect(trackMock).toHaveBeenCalledTimes(1);
    expect(settlementStore.size).toBe(1);
  });

  it("a replay reuses the stored credit plan, not a fresh split", async () => {
    vi.mocked(fetchRankCheckSerp).mockResolvedValue(rankResult(COST));
    // First attempt stored the plan but stopped before its debit.
    settlementStore.set(KEY, {
      key: KEY,
      runId: RUN,
      costUsd: COST,
      billedFailure: false,
      totalCostCredits: CREDITS,
      monthlyCredits: 0,
      topupCredits: CREDITS,
      monthlyState: "none",
      topupState: "pending",
    });
    await createDataforseoClient(billingCustomer).serp.rankCheck(rankInput);
    expect(trackMock).toHaveBeenCalledTimes(1);
    expect(trackMock).toHaveBeenCalledWith(
      expect.objectContaining({
        featureId: AUTUMN_SEO_DATA_TOPUP_BALANCE_FEATURE_ID,
        value: CREDITS,
      }),
      expect.anything(),
    );
  });

  it("a debit whose outcome is unknown is marked unconfirmed and never re-debited on replay", async () => {
    vi.mocked(fetchRankCheckSerp).mockResolvedValue(rankResult(COST));
    trackMock.mockImplementationOnce(() => {
      throw new Error("Autumn 502");
    });
    const client = createDataforseoClient(billingCustomer);
    await expect(client.serp.rankCheck(rankInput)).rejects.toThrow(
      "Autumn 502",
    );
    expect(settlementStore.get(KEY)).toMatchObject({
      monthlyState: "unconfirmed",
    });
    await client.serp.rankCheck(rankInput);
    expect(trackMock).toHaveBeenCalledTimes(1);
  });

  it("a debit left in flight by an earlier attempt is marked unconfirmed, not debited again", async () => {
    vi.mocked(fetchRankCheckSerp).mockResolvedValue(rankResult(COST));
    settlementStore.set(KEY, {
      key: KEY,
      runId: RUN,
      costUsd: COST,
      billedFailure: false,
      totalCostCredits: CREDITS,
      monthlyCredits: CREDITS,
      topupCredits: 0,
      monthlyState: "attempting",
      topupState: "none",
    });
    await createDataforseoClient(billingCustomer).serp.rankCheck(rankInput);
    expect(trackMock).not.toHaveBeenCalled();
    expect(settlementStore.get(KEY)).toMatchObject({
      monthlyState: "unconfirmed",
    });
  });

  it("a zero-cost call is recorded for the receipt with zero debit", async () => {
    vi.mocked(fetchRankCheckSerp).mockResolvedValue(rankResult(0));
    await createDataforseoClient(billingCustomer).serp.rankCheck(rankInput);
    expect(trackMock).not.toHaveBeenCalled();
    expect(settlementStore.get(KEY)).toMatchObject({
      costUsd: 0,
      totalCostCredits: 0,
      monthlyState: "none",
      topupState: "none",
    });
  });

  it("a billed failed call settles once, flagged as a billed failure", async () => {
    vi.mocked(fetchRankCheckSerp).mockRejectedValue(
      new DataforseoChargedTaskError(
        "Internal SE Server Error.",
        { costUsd: COST, path: ["v3", "serp"] },
        false,
        "UPSTREAM_UNAVAILABLE",
      ),
    );
    await expect(
      createDataforseoClient(billingCustomer).serp.rankCheck(rankInput),
    ).rejects.toThrow("Internal SE Server Error.");
    expect(settlementStore.get(KEY)).toMatchObject({
      costUsd: COST,
      billedFailure: true,
      monthlyState: "done",
    });
    expect(trackMock).toHaveBeenCalledTimes(1);
  });

  it("self-hosted mode records the call for the run's receipt without any debit", async () => {
    isHostedServerAuthModeMock.mockResolvedValue(false);
    vi.mocked(fetchRankCheckSerp).mockResolvedValue(rankResult(COST));
    await createDataforseoClient(billingCustomer).serp.rankCheck(rankInput);
    expect(checkMock).not.toHaveBeenCalled();
    expect(trackMock).not.toHaveBeenCalled();
    expect(settlementStore.get(KEY)).toMatchObject({
      costUsd: COST,
      totalCostCredits: 0,
      monthlyState: "none",
    });
  });
});
