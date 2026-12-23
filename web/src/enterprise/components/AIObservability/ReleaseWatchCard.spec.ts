// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import type * as Vuex from "vuex";
import type * as StreamQuery from "@/plugins/traces/composables/useLLMStreamQuery";
import type { GenAiAgentListItem } from "@/services/gen-ai-agent-mapping.service";
import { clearInsightsCaches } from "@/plugins/traces/llmInsightsCache";
import { releaseWatchMuteKey } from "./releaseWatch";

// Never settles: the card's queries are in flight until something cancels them.
const mockExecuteQuery = vi.fn(() => new Promise<unknown[]>(() => {}));
const mockCancelAll = vi.fn();
const mockGetStream = vi.fn().mockResolvedValue({ schema: [] });
vi.mock("@/plugins/traces/composables/useLLMStreamQuery", async (importOriginal) => ({
  ...(await importOriginal<typeof StreamQuery>()),
  useLLMStreamQuery: () => ({ executeQuery: mockExecuteQuery, cancelAll: mockCancelAll }),
}));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStream: mockGetStream }),
}));
vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof Vuex>()),
  useStore: () => ({
    state: { timezone: "UTC", selectedOrganization: { identifier: "default" } },
  }),
}));

import ReleaseWatchCard from "./ReleaseWatchCard.vue";

const variant = (version: string, firstSeen: number) =>
  ({
    name: "omp",
    env: "production",
    version,
    source_stream: "s1",
    first_seen: firstSeen,
  }) as GenAiAgentListItem;

describe("ReleaseWatchCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearInsightsCaches();
    localStorage.clear();
    mockExecuteQuery.mockImplementation(() => new Promise<unknown[]>(() => {}));
    mockGetStream.mockResolvedValue({ schema: [] });
  });

  it("cancels its in-flight queries when it unmounts", async () => {
    const wrapper = mount(ReleaseWatchCard, {
      props: {
        variants: [variant("1", 1_700_000_000_000_000), variant("2", 1_700_100_000_000_000)],
        stream: "s1",
      },
    });
    await flushPromises();
    expect(mockExecuteQuery).toHaveBeenCalled();
    expect(mockCancelAll).not.toHaveBeenCalled();

    wrapper.unmount();

    expect(mockCancelAll).toHaveBeenCalledTimes(1);
  });

  it("cancels prior in-flight queries when reloaded for a different pair", async () => {
    const wrapper = mount(ReleaseWatchCard, {
      props: {
        variants: [variant("1", 1_700_000_000_000_000), variant("2", 1_700_100_000_000_000)],
        stream: "s1",
      },
    });
    await flushPromises();
    expect(mockCancelAll).not.toHaveBeenCalled();

    await wrapper.setProps({
      variants: [variant("2", 1_700_100_000_000_000), variant("3", 1_700_200_000_000_000)],
    });
    await flushPromises();
    expect(mockCancelAll).toHaveBeenCalledTimes(1);
  });

  it("skips schema and queries when muted, keeps the unmute note, and loads on unmute", async () => {
    const v1 = variant("1", 1_700_000_000_000_000);
    const v2 = variant("2", 1_700_100_000_000_000);
    localStorage.setItem(releaseWatchMuteKey("default", "s1", v2), "1");

    const wrapper = mount(ReleaseWatchCard, {
      props: { variants: [v1, v2], stream: "s1" },
    });
    await flushPromises();

    expect(mockGetStream).not.toHaveBeenCalled();
    expect(mockExecuteQuery).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="release-watch-muted"]').exists()).toBe(true);

    await wrapper.find('[data-test="release-watch-unmute"]').trigger("click");
    await flushPromises();

    expect(mockGetStream).toHaveBeenCalledTimes(1);
    expect(mockExecuteQuery).toHaveBeenCalled();
  });

  it("keeps its numbers while a refresh runs, but not those a mute kept from being refreshed", async () => {
    const row = { traces: 40, sessions: 40 };
    mockExecuteQuery.mockImplementation(async () => [row]);
    const v2 = variant("2", 1_700_100_000_000_000);
    const wrapper = mount(ReleaseWatchCard, {
      props: { variants: [variant("1", 1_700_000_000_000_000), v2], stream: "s1", refreshKey: 0 },
    });
    await flushPromises();
    const card = () => wrapper.find('[data-test="release-watch-card"]').exists();
    expect(card()).toBe(true);

    mockExecuteQuery.mockImplementation(() => new Promise<unknown[]>(() => {}));
    // A refresh empties the page's caches.
    clearInsightsCaches();
    await wrapper.setProps({ refreshKey: 1 });
    await flushPromises();
    expect(card()).toBe(true);

    await wrapper.find('[data-test="release-watch-mute"]').trigger("click");
    await wrapper.setProps({ refreshKey: 2 });
    mockExecuteQuery.mockClear();
    await wrapper.find('[data-test="release-watch-unmute"]').trigger("click");
    await flushPromises();
    expect(mockExecuteQuery).toHaveBeenCalled();
    expect(card()).toBe(false);
  });

  it("does not cache failed comparisons and does not query if unmounted during getStream", async () => {
    const v1 = variant("1", 1_700_000_000_000_000);
    const v2 = variant("2", 1_700_100_000_000_000);
    mockExecuteQuery.mockRejectedValue(new Error("boom"));
    const first = mount(ReleaseWatchCard, { props: { variants: [v1, v2], stream: "s1" } });
    await flushPromises();
    const callsAfterFail = mockExecuteQuery.mock.calls.length;
    first.unmount();

    const second = mount(ReleaseWatchCard, { props: { variants: [v1, v2], stream: "s1" } });
    await flushPromises();
    expect(mockExecuteQuery.mock.calls.length).toBeGreaterThan(callsAfterFail);
    second.unmount();

    mockExecuteQuery.mockClear();
    const pendingSchema = Promise.withResolvers<{ schema: unknown[] }>();
    mockGetStream.mockReturnValueOnce(pendingSchema.promise);
    const third = mount(ReleaseWatchCard, { props: { variants: [v1, v2], stream: "s1" } });
    third.unmount();
    pendingSchema.resolve({ schema: [] });
    await flushPromises();
    expect(mockExecuteQuery).not.toHaveBeenCalled();
  });

  const windowRow = { traces: 50, failed: 1, sessions: 40, cost: 4, p95_us: 1000 };
  const pairProps = () => ({
    variants: [variant("1", 1_700_000_000_000_000), variant("2", 1_700_100_000_000_000)],
    stream: "s1",
  });

  it("shows partial numbers with a warning, and asks again instead of caching them", async () => {
    mockExecuteQuery.mockImplementation((async (...args: any[]) => {
      if (args[4]?.rejectIncomplete) throw new Error("incomplete");
      args[4]?.onIncomplete?.(["clamped to 24h"]);
      return [windowRow];
    }) as any);
    const first = mount(ReleaseWatchCard, { props: pairProps() });
    await flushPromises();
    expect(first.find('[data-test="release-watch-card"]').exists()).toBe(true);
    expect(first.find('[data-test="llm-partial-chip"]').exists()).toBe(true);
    const calls = mockExecuteQuery.mock.calls.length;
    first.unmount();

    mockExecuteQuery.mockImplementation((async () => [windowRow]) as any);
    const second = mount(ReleaseWatchCard, { props: pairProps() });
    await flushPromises();
    expect(mockExecuteQuery.mock.calls.length).toBe(calls * 2);
    expect(second.find('[data-test="llm-partial-chip"]').exists()).toBe(false);
  });

  describe("a window that failed or was cut short", () => {
    const NEXT = { ...windowRow, failed: 20, cost: 40 };
    type Outcome = "whole" | "failed" | "partial";
    /** Answers each arm's aggregate and messages by the version its SQL names. */
    const answer = (arms: { prev?: Outcome; next?: Outcome; prevMsgs?: Outcome }) => {
      mockGetStream.mockResolvedValue({ schema: [{ name: "status_message" }] });
      mockExecuteQuery.mockImplementation((async (...args: any[]) => {
        const sql: string = args[0];
        const isPrev = sql.includes("gen_ai_agent_version = '1'");
        const isMsgs = sql.includes("status_message");
        const outcome = isMsgs ? isPrev && arms.prevMsgs : isPrev ? arms.prev : arms.next;
        if (outcome === "failed") throw new Error("boom");
        if (outcome === "partial") args[4]?.onIncomplete?.(["clamped to 24h"]);
        if (isMsgs) return isPrev ? [] : [{ msg: "old failure" }];
        return [isPrev ? windowRow : NEXT];
      }) as any);
    };
    const open = async () => {
      const wrapper = mount(ReleaseWatchCard, { props: pairProps() });
      await flushPromises();
      const text = (id: string) => wrapper.find(`[data-test="release-watch-${id}"]`).text();
      const has = (id: string) => wrapper.find(`[data-test="${id}"]`).exists();
      return { text, has };
    };

    it("judges two whole windows", async () => {
      answer({});
      const card = await open();
      expect(card.has("release-watch-verdict")).toBe(true);
      expect(card.text("failureRate")).toContain("40.0%");
      expect(card.text("failureRate")).toMatch(/2\.0%.*regressed/s);
      expect(card.has("release-watch-introduced")).toBe(true);
    });

    it("a failed previous window reads as unavailable, not as zero, and gives no verdict", async () => {
      answer({ prev: "failed" });
      const card = await open();
      expect(card.has("llm-partial-chip")).toBe(true);
      expect(card.has("release-watch-verdict")).toBe(false);
      expect(card.text("failureRate")).toContain("40.0%");
      expect(card.text("failureRate")).toMatch(/was — · —/);
      // Both lists of messages arrived whole, and they alone tell what is new.
      expect(card.has("release-watch-introduced")).toBe(true);
    });

    it("a failed new window keeps the card with unavailable values", async () => {
      answer({ next: "failed" });
      const card = await open();
      expect(card.has("release-watch-card")).toBe(true);
      expect(card.has("release-watch-verdict")).toBe(false);
      expect(card.text("p95")).toMatch(/^P95 latency\s*—/);
      expect(card.text("failureRate")).toMatch(/was 2\.0% · —/);
    });

    it.each(["prev", "next"])(
      "a partial %s window shows its numbers and gives no verdict",
      async (arm) => {
        answer({ [arm]: "partial" });
        const card = await open();
        expect(card.has("release-watch-verdict")).toBe(false);
        expect(card.text("failureRate")).toMatch(/40\.0%.*was 2\.0% · —/s);
      },
    );

    it.each(["failed", "partial"] as const)(
      "names no new failure when the previous messages are %s",
      async (prevMsgs) => {
        answer({ prevMsgs });
        const card = await open();
        expect(card.has("release-watch-introduced")).toBe(false);
        expect(card.has("release-watch-verdict")).toBe(true);
      },
    );
  });

  it.each([
    { rows: 999, introduced: true },
    // The page is full, so the previous version may have failed this way in a trace left out.
    { rows: 1000, introduced: false },
  ])("names a new failure after $rows previous messages: $introduced", async (previous) => {
    mockGetStream.mockResolvedValue({ schema: [{ name: "status_message" }] });
    mockExecuteQuery.mockImplementation((async (sql: string) => {
      if (!sql.includes("status_message")) return [windowRow];
      return sql.includes("gen_ai_agent_version = '1'")
        ? Array.from({ length: previous.rows }, () => ({ msg: "timeout" }))
        : [{ msg: "quota exceeded" }];
    }) as any);
    const wrapper = mount(ReleaseWatchCard, { props: pairProps() });
    await flushPromises();
    const has = (id: string) => wrapper.find(`[data-test="${id}"]`).exists();
    expect(has("release-watch-introduced")).toBe(previous.introduced);
    expect(has("llm-partial-chip")).toBe(!previous.introduced);
  });

  it("keeps the card, marked partial, when only the failure-message query fails", async () => {
    mockGetStream.mockResolvedValue({ schema: [{ name: "status_message" }] });
    mockExecuteQuery.mockImplementation((async (sql: string) => {
      if (sql.includes("status_message")) throw new Error("boom");
      return [windowRow];
    }) as any);
    const wrapper = mount(ReleaseWatchCard, { props: pairProps() });
    await flushPromises();
    expect(wrapper.find('[data-test="release-watch-card"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="llm-partial-chip"]').exists()).toBe(true);
  });
});
