import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { createDataforseoClient } from "@/server/lib/dataforseo/client";
import { createWorkersOAuthMcpProps } from "@/server/mcp/context";
import {
  createOpenSeoMcpServer,
  READ_ONLY_TOOL_NAMES,
} from "@/server/mcp/server";

const reads = vi.hoisted(() => ({
  getProjectForOrganization: vi.fn(),
  getConfigById: vi.fn(),
  getKeywordsForConfig: vi.fn(),
  getKeywordHistoryForKeywords: vi.fn(),
  getConfigTrend: vi.fn(),
}));

vi.mock("@/server/features/projects/services/ProjectService", () => ({
  ProjectService: {
    getProjectForOrganization: reads.getProjectForOrganization,
  },
}));
vi.mock(
  "@/server/features/rank-tracking/repositories/RankTrackingRepository",
  () => ({
    RankTrackingRepository: {
      getConfigById: reads.getConfigById,
      getKeywordsForConfig: reads.getKeywordsForConfig,
      getKeywordHistoryForKeywords: reads.getKeywordHistoryForKeywords,
      getConfigTrend: reads.getConfigTrend,
    },
  }),
);
vi.mock(import("@/server/lib/dataforseo/client"), async (importOriginal) => ({
  ...(await importOriginal()),
  createDataforseoClient: vi.fn(() => {
    throw new Error(
      "Read-only rank history must not create a DataForSEO client",
    );
  }),
}));

vi.mock("cloudflare:workers", () => ({
  env: {},
  waitUntil: vi.fn(),
  DurableObject: class {
    readonly ctx = null;
  },
}));

const props = createWorkersOAuthMcpProps({
  userId: "access-service-token:client.access",
  userEmail: "client.access",
  organizationId: "shared-workspace",
  role: "member",
  baseUrl: "https://seo.example.com",
});

type Registered = {
  name: string;
  config: { description?: string; annotations?: { readOnlyHint?: boolean } };
};

function registeredTools(options?: { readOnly?: boolean }): Registered[] {
  const spy = vi.spyOn(McpServer.prototype, "registerTool");
  try {
    createOpenSeoMcpServer(props, options);
    return spy.mock.calls.map(([name, config]) => ({ name, config }));
  } finally {
    spy.mockRestore();
  }
}

describe("createOpenSeoMcpServer read-only mode", () => {
  it("CONTRACT: a read-only identity is offered exactly the stored-data read tools", () => {
    const names = registeredTools({ readOnly: true }).map((tool) => tool.name);

    expect(names).toContain("get_rank_tracker");
    expect(names).toContain("get_rank_history");

    expect(new Set(names)).toEqual(READ_ONLY_TOOL_NAMES);
    expect(names).toHaveLength(READ_ONLY_TOOL_NAMES.size);
    for (const paid of [
      "research_keywords",
      "get_backlinks_overview",
      "get_backlinks_profile",
      "run_rank_tracker",
      "run_site_audit",
      "get_audit_status",
      "save_report",
      "update_project_context",
      "create_project",
    ]) {
      expect(names).not.toContain(paid);
    }
  });

  it("CONTRACT: every read-only tool is annotated read-only and documented as free (no credits)", () => {
    const tools = registeredTools({ readOnly: true });

    for (const tool of tools) {
      expect(tool.config.annotations?.readOnlyHint, tool.name).toBe(true);
      expect(tool.config.description ?? "", tool.name).toMatch(
        /no credits|free/i,
      );
    }
  });

  it("returns stored history through read-only MCP without calling DataForSEO", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const trackerId = "22222222-2222-4222-8222-222222222222";
    const keywordId = "33333333-3333-4333-8333-333333333333";
    const client = new Client({ name: "readonly-test", version: "1.0.0" });
    const server = createOpenSeoMcpServer(props, { readOnly: true });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    reads.getProjectForOrganization.mockResolvedValue({ id: projectId });
    reads.getConfigById.mockResolvedValue({
      id: trackerId,
      domain: "example.com",
      locationName: "Calgary",
      devices: "desktop",
      scheduleInterval: "weekly",
    });
    reads.getKeywordsForConfig.mockResolvedValue([
      { id: keywordId, keyword: "test keyword" },
    ]);
    reads.getKeywordHistoryForKeywords.mockResolvedValue([
      {
        trackingKeywordId: keywordId,
        checkedAt: "2026-10-06 10:00:00",
        device: "desktop",
        position: null,
        url: null,
      },
    ]);
    reads.getConfigTrend.mockResolvedValue([]);

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool({
        name: "get_rank_history",
        arguments: { projectId, trackerId, sinceDays: 30 },
      });
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        keywords: [
          { trackingKeywordId: keywordId, checks: [{ position: null }] },
        ],
      });
      expect(reads.getKeywordHistoryForKeywords).toHaveBeenCalledWith(
        trackerId,
        [keywordId],
        30,
      );
      expect(createDataforseoClient).not.toHaveBeenCalled();
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("keeps the full tool set, including get_project_overview, for people", () => {
    const names = registeredTools().map((tool) => tool.name);

    expect(names).toContain("get_project_overview");
    expect(names).toContain("research_keywords");
    expect(names.length).toBeGreaterThan(READ_ONLY_TOOL_NAMES.size);
  });
});
