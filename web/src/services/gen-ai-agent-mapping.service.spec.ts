// Copyright 2026 OpenObserve Inc.
import { beforeEach, describe, it, expect, vi } from "vitest";

const getMock = vi.fn();
const putMock = vi.fn();
const postMock = vi.fn();

vi.mock("./product_analytics", () => ({ default: { track: vi.fn() } }));

vi.mock("./http", () => ({
  default: () => ({
    get: getMock,
    put: putMock,
    post: postMock,
  }),
}));

import genAiAgentMappingService, {
  clearGenAiAgentMappingCache,
  HARNESS_STRIP_BATCH,
} from "./gen-ai-agent-mapping.service";
import analytics from "./product_analytics";
import { NORMAL_STALE_TIME } from "@/composables/query/cachePolicy";
import { purgeAllQueries, purgeOrgQueries } from "@/composables/query/queryClient";

describe("listAgents", () => {
  it("surfaces env and version", async () => {
    getMock.mockResolvedValueOnce({
      data: {
        agents: [
          {
            name: "agent-a",
            id: "id-1",
            source_stream: "default",
            source_stream_type: "traces",
            env: "production",
            version: "1.2.0",
          },
        ],
      },
    });
    const res = await genAiAgentMappingService.listAgents("org", 1, 2);
    expect(res.agents[0].env).toBe("production");
    expect(res.agents[0].version).toBe("1.2.0");
  });

  it("parses first_seen/last_seen when present, and null when absent", async () => {
    getMock.mockResolvedValueOnce({
      data: {
        agents: [
          {
            name: "agent-with-times",
            id: "id-2",
            source_stream: "default",
            source_stream_type: "traces",
            env: "production",
            version: "1.2.0",
            first_seen: 1700000000000000,
            last_seen: 1700000100000000,
          },
          {
            name: "agent-without-times",
            id: "id-3",
            source_stream: "default",
            source_stream_type: "traces",
            env: "production",
            version: "1.2.0",
          },
        ],
      },
    });
    const res = await genAiAgentMappingService.listAgents("org", 1, 2);
    expect(res.agents[0].first_seen).toBe(1700000000000000);
    expect(res.agents[0].last_seen).toBe(1700000100000000);
    expect(res.agents[1].first_seen).toBeNull();
    expect(res.agents[1].last_seen).toBeNull();
  });
});

describe("listVersionsForCompare", () => {
  const nowMicros = 1_700_000_000_000_000;

  it("uses a µs wide window (guards the RETENTION_MS off-by-1000)", async () => {
    getMock.mockResolvedValueOnce({ data: { agents: [] } });

    await genAiAgentMappingService.listVersionsForCompare("org", "checkout-agent", null, nowMicros);

    expect(getMock).toHaveBeenCalledWith("/api/org/gen_ai/agents", {
      params: {
        start_time: nowMicros - 2_592_000_000_000,
        end_time: nowMicros,
      },
    });
  });

  it("widens the window to the page start when the page window is longer than retention", async () => {
    const pageStart = nowMicros - 90 * 24 * 3600 * 1000 * 1000;
    getMock.mockResolvedValueOnce({ data: { agents: [] } });

    await genAiAgentMappingService.listVersionsForCompare(
      "org",
      "checkout-agent",
      null,
      nowMicros,
      pageStart,
    );

    expect(getMock).toHaveBeenLastCalledWith("/api/org/gen_ai/agents", {
      params: { start_time: pageStart, end_time: nowMicros },
    });
  });

  it("keeps the retention window when the page window is shorter", async () => {
    const pageStart = nowMicros - 7 * 24 * 3600 * 1000 * 1000;
    getMock.mockResolvedValueOnce({ data: { agents: [] } });

    await genAiAgentMappingService.listVersionsForCompare(
      "org",
      "checkout-agent",
      null,
      nowMicros,
      pageStart,
    );

    expect(getMock).toHaveBeenLastCalledWith("/api/org/gen_ai/agents", {
      params: { start_time: nowMicros - 2_592_000_000_000, end_time: nowMicros },
    });
  });

  it("returns versions outside the page window and excludes the version:null (UNSET) row", async () => {
    getMock.mockResolvedValueOnce({
      data: {
        agents: [
          {
            name: "checkout-agent",
            source_stream: "default",
            source_stream_type: "traces",
            env: "production",
            version: "1.4.0",
            first_seen: nowMicros - 6 * 24 * 3600 * 1000 * 1000,
            last_seen: nowMicros - 5 * 24 * 3600 * 1000 * 1000,
          },
          {
            name: "checkout-agent",
            source_stream: "default",
            source_stream_type: "traces",
            env: "production",
            version: "1.5.0",
            first_seen: nowMicros - 3600 * 1000 * 1000,
            last_seen: nowMicros,
          },
          {
            name: "checkout-agent",
            source_stream: "default",
            source_stream_type: "traces",
            env: "production",
            version: null,
          },
        ],
      },
    });

    const result = await genAiAgentMappingService.listVersionsForCompare(
      "org",
      "checkout-agent",
      null,
      nowMicros,
    );

    const versions = result.map((a) => a.version).sort();
    expect(versions).toEqual(["1.4.0", "1.5.0"]);
  });

  it("filters by agentName", async () => {
    getMock.mockResolvedValueOnce({
      data: {
        agents: [
          {
            name: "checkout-agent",
            source_stream: "default",
            source_stream_type: "traces",
            env: "production",
            version: "1.4.0",
          },
          {
            name: "other-agent",
            source_stream: "default",
            source_stream_type: "traces",
            env: "production",
            version: "9.9.9",
          },
        ],
      },
    });

    const result = await genAiAgentMappingService.listVersionsForCompare(
      "org",
      "checkout-agent",
      null,
      nowMicros,
    );

    expect(result).toHaveLength(1);
    expect(result[0].version).toBe("1.4.0");
  });

  it("filters by env when env is provided, and does not filter when env is null", async () => {
    getMock.mockResolvedValueOnce({
      data: {
        agents: [
          {
            name: "checkout-agent",
            source_stream: "default",
            source_stream_type: "traces",
            env: "production",
            version: "1.4.0",
          },
          {
            name: "checkout-agent",
            source_stream: "default",
            source_stream_type: "traces",
            env: "staging",
            version: "1.5.0",
          },
        ],
      },
    });

    const scoped = await genAiAgentMappingService.listVersionsForCompare(
      "org",
      "checkout-agent",
      "production",
      nowMicros,
    );
    expect(scoped).toHaveLength(1);
    expect(scoped[0].env).toBe("production");

    getMock.mockResolvedValueOnce({
      data: {
        agents: [
          {
            name: "checkout-agent",
            source_stream: "default",
            source_stream_type: "traces",
            env: "production",
            version: "1.4.0",
          },
          {
            name: "checkout-agent",
            source_stream: "default",
            source_stream_type: "traces",
            env: "staging",
            version: "1.5.0",
          },
        ],
      },
    });

    const all = await genAiAgentMappingService.listVersionsForCompare(
      "org",
      "checkout-agent",
      null,
      nowMicros,
    );
    expect(all).toHaveLength(2);
  });
});

describe("save analytics", () => {
  beforeEach(() => vi.mocked(analytics.track).mockClear());

  it("tracks gen_ai_agent_mapping_saved once the server confirms", async () => {
    putMock.mockResolvedValueOnce({ data: {} });
    await genAiAgentMappingService.save("org", {} as any);
    expect(analytics.track).toHaveBeenCalledWith("gen_ai_agent_mapping_saved");
  });

  it("does not track when the save is rejected", async () => {
    putMock.mockRejectedValueOnce(new Error("boom"));
    await expect(genAiAgentMappingService.save("org", {} as any)).rejects.toThrow("boom");
    expect(analytics.track).not.toHaveBeenCalled();
  });
});

describe("stripHarness", () => {
  beforeEach(() => {
    postMock.mockReset();
  });

  const echo = async (_url: string, body: { texts: string[] }) => ({
    data: {
      results: body.texts.map((text) => ({ text: text.toUpperCase(), hidden: 1, only: null })),
    },
  });

  it("posts the patterns and texts to the server and returns its results", async () => {
    postMock.mockImplementation(echo);
    const patterns = ["regex (?s)<env>.*?</env>"];
    const out = await genAiAgentMappingService.stripHarness("org", patterns, ["a", "b"]);
    expect(postMock).toHaveBeenCalledWith("/api/org/settings/gen_ai/harness_strip", {
      patterns,
      texts: ["a", "b"],
    });
    expect(out.map((r) => r.text)).toEqual(["A", "B"]);
  });

  it("splits texts into batches the server accepts and keeps their order", async () => {
    postMock.mockImplementation(echo);
    const texts = Array.from({ length: HARNESS_STRIP_BATCH + 2 }, (_, i) => `t${i}`);
    const out = await genAiAgentMappingService.stripHarness("org", ["tag job"], texts);
    expect(postMock).toHaveBeenCalledTimes(2);
    expect(postMock.mock.calls[1][1].texts).toEqual(texts.slice(HARNESS_STRIP_BATCH));
    expect(out.map((r) => r.text)).toEqual(texts.map((t) => t.toUpperCase()));
  });
});

describe("get — org-scoped cache and purge", () => {
  beforeEach(() => {
    getMock.mockReset();
    putMock.mockReset();
    clearGenAiAgentMappingCache();
    vi.useRealTimers();
  });

  it("caches per org within TTL and keeps separate entries per org", async () => {
    getMock
      .mockResolvedValueOnce({ data: { agent_name_fields: ["org_a_field"] } })
      .mockResolvedValueOnce({ data: { agent_name_fields: ["org_b_field"] } });

    const a1 = await genAiAgentMappingService.get("org-a");
    const a2 = await genAiAgentMappingService.get("org-a");
    const b1 = await genAiAgentMappingService.get("org-b");

    expect(a1.agent_name_fields).toEqual(["org_a_field"]);
    expect(a2.agent_name_fields).toEqual(["org_a_field"]);
    expect(b1.agent_name_fields).toEqual(["org_b_field"]);
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it("deduplicates concurrent in-flight requests for the same org", async () => {
    let resolveReq!: (v: unknown) => void;
    getMock.mockReturnValueOnce(new Promise((r) => (resolveReq = r)));

    const p1 = genAiAgentMappingService.get("org-dedupe");
    const p2 = genAiAgentMappingService.get("org-dedupe");
    resolveReq({ data: { session_title: "first_request" } });
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(getMock).toHaveBeenCalledTimes(1);
    expect(r1.session_title).toBe("first_request");
    expect(r2.session_title).toBe("first_request");
  });

  it("refreshes the cache on save and clears it on org switch or logout purge", async () => {
    getMock.mockResolvedValueOnce({ data: { agent_name_fields: ["old"] } });
    await genAiAgentMappingService.get("org-purge");

    putMock.mockResolvedValueOnce({ data: { agent_name_fields: ["updated"] } });
    await genAiAgentMappingService.save("org-purge", {
      ...genAiAgentMappingService.emptyConfig(),
      agent_name_fields: ["updated"],
    });
    const afterSave = await genAiAgentMappingService.get("org-purge");
    expect(afterSave.agent_name_fields).toEqual(["updated"]);
    expect(getMock).toHaveBeenCalledTimes(1);

    purgeOrgQueries("org-purge");
    getMock.mockResolvedValueOnce({ data: { agent_name_fields: ["after-org-switch"] } });
    const afterOrg = await genAiAgentMappingService.get("org-purge");
    expect(afterOrg.agent_name_fields).toEqual(["after-org-switch"]);
    expect(getMock).toHaveBeenCalledTimes(2);

    purgeAllQueries();
    getMock.mockResolvedValueOnce({ data: { agent_name_fields: ["after-logout"] } });
    const afterLogout = await genAiAgentMappingService.get("org-purge");
    expect(afterLogout.agent_name_fields).toEqual(["after-logout"]);
    expect(getMock).toHaveBeenCalledTimes(3);
  });

  it("caches permanent 404/403 responses until TTL expiry while retrying transient 500s", async () => {
    vi.useFakeTimers();
    const notFound = Object.assign(new Error("not found"), { response: { status: 404 } });
    getMock.mockRejectedValueOnce(notFound);
    await expect(genAiAgentMappingService.get("oss-org")).rejects.toBe(notFound);
    await expect(genAiAgentMappingService.get("oss-org")).rejects.toBe(notFound);
    expect(getMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(NORMAL_STALE_TIME + 1);
    getMock.mockResolvedValueOnce({ data: { agent_name_fields: ["now-enabled"] } });
    const recovered = await genAiAgentMappingService.get("oss-org");
    expect(recovered.agent_name_fields).toEqual(["now-enabled"]);
    expect(getMock).toHaveBeenCalledTimes(2);

    const transient = Object.assign(new Error("boom"), { response: { status: 500 } });
    getMock.mockRejectedValueOnce(transient).mockResolvedValueOnce({ data: {} });
    await expect(genAiAgentMappingService.get("flaky-org")).rejects.toBe(transient);
    await genAiAgentMappingService.get("flaky-org");
    expect(getMock).toHaveBeenCalledTimes(4);
    vi.useRealTimers();
  });

  it("prevents an older in-flight GET from overwriting a newer save and prevents post-purge PUT from repopulating cache", async () => {
    let resolveGet!: (v: unknown) => void;
    getMock.mockReturnValueOnce(new Promise((r) => (resolveGet = r)));
    putMock.mockResolvedValueOnce({ data: { agent_name_fields: ["saved_field"] } });

    const pendingGet = genAiAgentMappingService.get("org-race");
    await genAiAgentMappingService.save("org-race", {
      ...genAiAgentMappingService.emptyConfig(),
      agent_name_fields: ["saved_field"],
    });
    resolveGet({ data: { agent_name_fields: ["stale_field"] } });
    await pendingGet;

    const current = await genAiAgentMappingService.get("org-race");
    expect(current.agent_name_fields).toEqual(["saved_field"]);
    expect(getMock).toHaveBeenCalledTimes(1);

    let resolvePut!: (v: unknown) => void;
    putMock.mockReturnValueOnce(new Promise((r) => (resolvePut = r)));
    const pendingPut = genAiAgentMappingService.save("org-race", {
      ...genAiAgentMappingService.emptyConfig(),
      agent_name_fields: ["post_purge_field"],
    });
    purgeAllQueries();
    resolvePut({ data: { agent_name_fields: ["post_purge_field"] } });
    await pendingPut;

    getMock.mockResolvedValueOnce({ data: { agent_name_fields: ["fresh_after_purge"] } });
    const afterPurge = await genAiAgentMappingService.get("org-race");
    expect(afterPurge.agent_name_fields).toEqual(["fresh_after_purge"]);
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it("prevents a GET started mid-PUT from overwriting the saved config", async () => {
    let resolvePut!: (v: unknown) => void;
    let resolveMidGet!: (v: unknown) => void;
    putMock.mockReturnValueOnce(new Promise((r) => (resolvePut = r)));
    getMock.mockReturnValueOnce(new Promise((r) => (resolveMidGet = r)));

    const pendingPut = genAiAgentMappingService.save("org-mid-put", {
      ...genAiAgentMappingService.emptyConfig(),
      agent_name_fields: ["saved_v2"],
    });
    const pendingMidGet = genAiAgentMappingService.get("org-mid-put");

    resolvePut({ data: { agent_name_fields: ["saved_v2"] } });
    await pendingPut;

    resolveMidGet({ data: { agent_name_fields: ["stale_v1"] } });
    await pendingMidGet;

    const current = await genAiAgentMappingService.get("org-mid-put");
    expect(current.agent_name_fields).toEqual(["saved_v2"]);
    expect(getMock).toHaveBeenCalledTimes(1);
  });
});
