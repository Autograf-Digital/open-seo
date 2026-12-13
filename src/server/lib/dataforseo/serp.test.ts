import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/lib/runtime-env", () => ({
  getRequiredEnvValue: vi.fn(async () => "test-api-key"),
}));

import {
  fetchLiveSerp,
  fetchRankCheckSerp,
  fetchRankCheckTaskResult,
  postRankCheckTasks,
} from "@/server/lib/dataforseo/serp";

function parseDataforseoRequestBody(init: RequestInit | undefined): unknown[] {
  const body = init?.body;
  if (typeof body !== "string") {
    throw new Error("Expected DataForSEO request body to be a string");
  }
  const payload: unknown = JSON.parse(body);
  if (!Array.isArray(payload)) {
    throw new Error("Expected a DataForSEO task array");
  }
  return payload;
}

describe("live SERP", () => {
  // 40102 is the documented "No Search Results." code (40501 is "Invalid
  // Field."). isNoResultsTask matches on the status message, not the code, so
  // this stays correct whichever code DataForSEO attaches to the message.
  it("returns an empty result for DataForSEO's no-results task", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          status_code: 20000,
          tasks: [
            {
              status_code: 40102,
              status_message: "No Search Results.",
              path: ["v3", "serp", "google", "organic", "live", "advanced"],
              cost: 0.002,
              result_count: 0,
              result: [],
            },
          ],
        }),
      ),
    );

    await expect(
      fetchLiveSerp({
        keyword: "obscure query",
        locationCode: 2840,
        languageCode: "en",
      }),
    ).resolves.toMatchObject({
      data: [],
      billing: { costUsd: 0.002 },
    });
  });
});

describe("rank check task queue", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("posts queued tasks, maps ids by tag, and sums cost over all entries", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status_code: 20000,
        tasks: [
          {
            id: "task-a",
            status_code: 20100,
            cost: 0.0006,
            data: { tag: "kw-1:desktop" },
          },
          {
            id: "task-b",
            status_code: 20100,
            cost: 0.0006,
            data: { tag: "kw-1:mobile" },
          },
          {
            id: "task-c",
            status_code: 40006,
            status_message: "Task Limit Exceeded",
            cost: 0.0006,
            data: { tag: "kw-2:desktop" },
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await postRankCheckTasks({
      tasks: [
        { keyword: "alpha", keywordId: "kw-1", device: "desktop" },
        { keyword: "alpha", keywordId: "kw-1", device: "mobile" },
        { keyword: "beta", keywordId: "kw-2", device: "desktop" },
      ],
      locationCode: 2840,
      languageCode: "en",
      depth: 20,
    });

    expect(
      fetchMock.mock.calls.map(([url]) =>
        typeof url === "string" || url instanceof URL
          ? url.toString()
          : url.url,
      ),
    ).toEqual(["https://api.dataforseo.com/v3/serp/google/organic/task_post"]);

    const payload = parseDataforseoRequestBody(fetchMock.mock.calls[0]?.[1]);
    expect(payload).toMatchObject([
      { tag: "kw-1:desktop", device: "desktop" },
      { tag: "kw-1:mobile", device: "mobile" },
      { tag: "kw-2:desktop", device: "desktop" },
    ]);
    for (const task of payload) {
      expect(task).not.toHaveProperty("stop_crawl_on_match");
      expect(task).not.toHaveProperty("find_targets_in");
    }
    expect(result.data).toEqual([
      {
        keyword: "alpha",
        keywordId: "kw-1",
        device: "desktop",
        taskId: "task-a",
      },
      {
        keyword: "alpha",
        keywordId: "kw-1",
        device: "mobile",
        taskId: "task-b",
      },
    ]);
    // The rejected entry's cost is still metered: a charge is a charge.
    expect(result.billing.costUsd).toBeCloseTo(0.0018, 10);
    expect(result.billing.path).toEqual([
      "v3",
      "serp",
      "google",
      "organic",
      "task_post",
    ]);
  });

  it("reports a queued task still in progress as pending", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status_code: 20000,
        tasks: [{ id: "task-a", status_code: 40602 }],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await fetchRankCheckTaskResult({
      taskId: "task-a",
      keywordId: "kw-1",
      keyword: "alpha",
      targetDomain: "example.com",
    });

    expect(outcome).toEqual({ status: "pending" });
  });

  it.each([
    ["www.example.com", "example.com", "https://www.example.com/page", undefined],
    ["google.com", "google.com", "https://google.com/intl/en/about/", undefined],
    ["example.com", "example.com", "https://example.com/goto?item=3", "https://example.com"],
  ] as const)("preserves the direct organic result %s at rank 3", async (domain, target, url, breadcrumb) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status_code: 20000,
        tasks: [
          {
            id: "task-a",
            status_code: 20000,
            cost: 0,
            path: ["v3", "serp", "google", "organic", "task_get", "advanced"],
            result: [
              {
                items: [
                  {
                    type: "organic",
                    rank_group: 3,
                    rank_absolute: 4,
                    domain,
                    url,
                    breadcrumb,
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await fetchRankCheckTaskResult({
      taskId: "task-a",
      keywordId: "kw-1",
      keyword: "alpha",
      targetDomain: target,
    });

    expect(outcome).toEqual({
      status: "completed",
      result: {
        keywordId: "kw-1",
        keyword: "alpha",
        position: 3,
        url,
        serpFeatures: ["organic"],
      },
    });
  });

  // Organic items checked into the 29 Nov 2026 A1 SERP fixture in 6d7d79ef.
  const a1SerpItems = [
    {
      type: "organic",
      rank_group: 1,
      rank_absolute: 1,
      domain: "google.com",
      url: "https://google.com/goto?url=CAESUQHE",
      breadcrumb: "https://a1closets.ca",
      website_name: "a1closets.ca",
    },
    {
      type: "organic",
      rank_group: 2,
      rank_absolute: 2,
      domain: "google.com",
      url: "https://google.com/goto?url=CAESXQHE",
      breadcrumb: "https://a1-closets.myshopify.com",
      website_name: "myshopify.com",
    },
  ];

  it.each(["a1closets.ca", "www.a1closets.ca"])(
    "returns a numeric position for the mobile Google rank check for %s",
    async (targetDomain) => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          status_code: 20000,
          tasks: [
            {
              status_code: 20000,
              cost: 0,
              path: ["v3", "serp", "google", "organic", "live", "advanced"],
              result: [{ items: a1SerpItems }],
            },
          ],
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      await expect(
        fetchRankCheckSerp({
          keyword: "a1 closets",
          keywordId: "kw-a1",
          locationCode: 2124,
          languageCode: "en",
          device: "mobile",
          targetDomain,
          depth: 40,
        }),
      ).resolves.toMatchObject({
        data: { position: 1, url: "https://a1closets.ca" },
      });
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        "https://api.dataforseo.com/v3/serp/google/organic/live/advanced",
      );
      const payload = parseDataforseoRequestBody(fetchMock.mock.calls[0]?.[1]);
      expect(payload).toMatchObject([{ device: "mobile", os: "android" }]);
      const [task] = payload;
      expect(task).not.toHaveProperty("stop_crawl_on_match");
      expect(task).not.toHaveProperty("find_targets_in");
    },
  );

  it.each([
    ["a1closets.ca", 1],
    ["www.a1closets.ca", 1],
    ["google.com", null],
  ])(
    "matches the underlying site in the queued Google result for %s",
    async (targetDomain, position) => {
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValue(
          Response.json({
            status_code: 20000,
            tasks: [
              {
                id: "task-goto",
                status_code: 20000,
                cost: 0,
                path: [
                  "v3",
                  "serp",
                  "google",
                  "organic",
                  "task_get",
                  "advanced",
                ],
                result: [{ items: a1SerpItems }],
              },
            ],
          }),
        ),
      );

      await expect(
        fetchRankCheckTaskResult({
          taskId: "task-goto",
          keywordId: "kw-a1",
          keyword: "a1 closets",
          targetDomain,
        }),
      ).resolves.toMatchObject({
        status: "completed",
        result: {
          position,
          url: position === null ? null : "https://a1closets.ca",
        },
      });
    },
  );
});
