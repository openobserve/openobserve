// @vitest-environment jsdom
// Tests for useLlmTraceStreams — the shared LLM trace-stream loader
// extracted verbatim from SessionsList.vue (loadTraceStreams /
// ensureStreamsLoaded). Behavior must stay byte-identical to the original:
//   • filters streams whose settings.is_llm_stream === false
//   • clamps the passed activeStream ref to the first available stream when
//     it's not already in the list
//   • on error: empties availableStreams, clears activeStream, still marks
//     streamsLoaded true
//   • ensureStreamsLoaded memoizes the in-flight/completed load promise

import { describe, it, expect, vi, beforeEach } from "vitest";
import { effectScope, ref } from "vue";

const getStreams = vi.fn();

vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStreams }),
}));

// No org by default: the default stream comes from the stream list alone, without the agents read.
const org = vi.hoisted(() => ({ id: "" }));
vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: org.id } } }),
}));
vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "true", isCloud: "false" } }));
const fetchQuery = vi.hoisted(() => vi.fn());
vi.mock("@/composables/query/queryClient", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  queryClient: { fetchQuery },
}));

import { defaultLlmStream, useLlmTraceStreams } from "./useLlmTraceStreams";

beforeEach(() => {
  getStreams.mockReset();
  fetchQuery.mockReset();
  org.id = "";
});

describe("useLlmTraceStreams", () => {
  it("filters out streams with is_llm_stream === false and clamps activeStream", async () => {
    getStreams.mockResolvedValue({
      list: [
        { name: "a", settings: { is_llm_stream: true } },
        { name: "b", settings: { is_llm_stream: false } },
        { name: "c" },
      ],
    });

    const activeStream = ref("not-in-list");
    const { availableStreams, streamsLoaded, loadTraceStreams } = useLlmTraceStreams(activeStream);

    await loadTraceStreams();

    expect(availableStreams.value).toEqual(["a", "c"]);
    expect(streamsLoaded.value).toBe(true);
    expect(activeStream.value).toBe("a");
  });

  it("does not clamp activeStream when it's already in the list", async () => {
    getStreams.mockResolvedValue({
      list: [{ name: "a", settings: { is_llm_stream: true } }, { name: "c" }],
    });

    const activeStream = ref("c");
    const { loadTraceStreams } = useLlmTraceStreams(activeStream);

    await loadTraceStreams();

    expect(activeStream.value).toBe("c");
  });

  it("on rejection: empties availableStreams, clears activeStream, marks streamsLoaded", async () => {
    getStreams.mockRejectedValue(new Error("boom"));

    const activeStream = ref("whatever");
    const { availableStreams, streamsLoaded, loadTraceStreams } = useLlmTraceStreams(activeStream);

    await loadTraceStreams();

    expect(availableStreams.value).toEqual([]);
    expect(activeStream.value).toBe("");
    expect(streamsLoaded.value).toBe(true);
  });

  it("keeps a stream picked while the agents were being read", async () => {
    org.id = "acme";
    getStreams.mockResolvedValue({ list: [{ name: "a" }, { name: "c" }] });
    let resolveAgents: (v: unknown) => void = () => undefined;
    fetchQuery.mockReturnValue(new Promise((r) => (resolveAgents = r)));

    const activeStream = ref("");
    const { loadTraceStreams } = useLlmTraceStreams(activeStream, (k: string) => k);
    const load = loadTraceStreams();
    await vi.waitFor(() => expect(fetchQuery).toHaveBeenCalled());
    activeStream.value = "c";
    resolveAgents({ agents: [{ name: "x", source_stream: "a", last_seen: 1 }] });
    await load;

    expect(activeStream.value).toBe("c");
  });

  it("requests no agents when its page is gone before the streams land", async () => {
    org.id = "acme";
    const streams = Promise.withResolvers<{ list: object[] }>();
    getStreams.mockReturnValue(streams.promise);
    fetchQuery.mockResolvedValue({ agents: [] });
    const scope = effectScope();
    const activeStream = ref("");
    const { loadTraceStreams } = scope.run(() => useLlmTraceStreams(activeStream, (k) => k))!;
    const load = loadTraceStreams();
    scope.stop();
    streams.resolve({ list: [{ name: "a" }, { name: "c" }] });
    await load;
    expect(fetchQuery).not.toHaveBeenCalled();
    expect(activeStream.value).toBe("");
  });

  it("ensureStreamsLoaded memoizes the loader across multiple calls", async () => {
    getStreams.mockResolvedValue({ list: [{ name: "a" }] });

    const activeStream = ref("");
    const { ensureStreamsLoaded } = useLlmTraceStreams(activeStream);

    await Promise.all([ensureStreamsLoaded(), ensureStreamsLoaded()]);

    expect(getStreams).toHaveBeenCalledTimes(1);
  });
});

describe("defaultLlmStream", () => {
  it("opens on the first app stream, never the judge's `_evaluator` while another exists", () => {
    expect(defaultLlmStream(["_evaluator", "default", "qa"])).toBe("default");
    expect(defaultLlmStream(["_evaluator"])).toBe("_evaluator");
    expect(defaultLlmStream([])).toBe("");
  });
});
