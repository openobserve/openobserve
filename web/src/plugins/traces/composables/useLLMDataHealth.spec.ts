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

const getDataHealth = vi.fn();
vi.mock("@/services/gen-ai-data-health.service", () => ({
  getDataHealth: (...args: unknown[]) => getDataHealth(...args),
}));

import { ref } from "vue";
import { useLLMDataHealth } from "./useLLMDataHealth";
import { clearInsightsCaches } from "../llmInsightsCache";
import { purgeAllQueries } from "@/composables/query/queryClient";

const params = { stream_name: "llm", start_time: 1, end_time: 2, agent: "a" };

const response = (samples?: string[]) => ({
  data: {
    checked_at: 1,
    checks: [
      { id: "missing_session_id", status: "warning", affected: 2, total: 4, samples },
      { id: "zero_duration_spans", status: "pass", affected: 0, total: 4, samples: samples && [] },
    ],
  },
});

beforeEach(() => {
  getDataHealth.mockReset();
  clearInsightsCaches();
});

describe("useLLMDataHealth — samples in the load", () => {
  it("a load that asks for samples gets them in the same request", async () => {
    const h = useLLMDataHealth();
    getDataHealth.mockResolvedValueOnce(response(["t1"]));
    await h.fetchHealth("org", { ...params, include_samples: true });
    expect(getDataHealth).toHaveBeenCalledTimes(1);
    expect(getDataHealth.mock.calls[0][1].include_samples).toBe(true);
    expect(h.samples.value).toEqual({ missing_session_id: ["t1"], zero_duration_spans: [] });
  });
});

describe("useLLMDataHealth — errors", () => {
  it("marks a 404 as a server without the endpoint, and any other failure as an error only", async () => {
    const h = useLLMDataHealth();
    getDataHealth.mockRejectedValueOnce({ isAxiosError: true, response: { status: 404 } });
    await h.fetchHealth("org", params);
    expect([h.error.value, h.unsupported.value]).toEqual([true, true]);

    getDataHealth.mockRejectedValueOnce({ isAxiosError: true, response: { status: 500 } });
    await h.fetchHealth("org", params);
    expect([h.error.value, h.unsupported.value]).toEqual([true, false]);

    getDataHealth.mockResolvedValueOnce(response());
    await h.fetchHealth("org", params);
    expect([h.error.value, h.unsupported.value]).toEqual([false, false]);
  });
});

describe("useLLMDataHealth — samples", () => {
  it("the default load asks for no samples; the drawer's request asks once", async () => {
    const h = useLLMDataHealth();
    getDataHealth.mockResolvedValueOnce(response());
    await h.fetchHealth("org", params);
    expect(getDataHealth).toHaveBeenCalledTimes(1);
    expect(getDataHealth.mock.calls[0][1].include_samples).toBe(false);
    expect(h.samples.value).toBeNull();

    getDataHealth.mockResolvedValueOnce(response(["t1", "t2"]));
    await h.fetchSamples();
    expect(getDataHealth.mock.calls[1]).toEqual([
      "org",
      { ...params, include_samples: true },
      expect.any(AbortSignal),
    ]);
    expect(h.samples.value).toEqual({ missing_session_id: ["t1", "t2"], zero_duration_spans: [] });

    // Loaded for this scope: reopening the drawer costs nothing.
    await h.fetchSamples();
    expect(getDataHealth).toHaveBeenCalledTimes(2);
  });

  it("a new scope clears the samples and drops a samples answer still in flight", async () => {
    const h = useLLMDataHealth();
    getDataHealth.mockResolvedValueOnce(response());
    await h.fetchHealth("org", params);

    const late = Promise.withResolvers<unknown>();
    getDataHealth.mockReturnValueOnce(late.promise);
    const pending = h.fetchSamples();

    getDataHealth.mockResolvedValueOnce(response());
    await h.fetchHealth("org", { ...params, agent: "b" });
    late.resolve(response(["old"]));
    await pending;
    expect(h.samples.value).toBeNull();
    expect(h.samplesLoading.value).toBe(false);
  });
});

describe("useLLMDataHealth — scope changes", () => {
  it("a new scope hides the previous answer while it loads", async () => {
    const h = useLLMDataHealth();
    getDataHealth.mockResolvedValueOnce(response());
    await h.fetchHealth("org", params);
    expect(h.health.value).not.toBeNull();

    getDataHealth.mockReturnValueOnce(new Promise(() => {}));
    void h.fetchHealth("org", { ...params, agent: "b" });
    expect(h.health.value).toBeNull();
    expect(h.checkedWindow.value).toBeNull();
  });

  it("a rerun of the same scope keeps the current answer while it loads", async () => {
    const h = useLLMDataHealth();
    getDataHealth.mockResolvedValueOnce(response());
    await h.fetchHealth("org", params);

    getDataHealth.mockReturnValueOnce(new Promise(() => {}));
    void h.fetchHealth("org", { ...params, refresh: true });
    expect(h.health.value).not.toBeNull();
    expect(h.checkedWindow.value).toEqual({ start: 1, end: 2 });
    expect(h.checkedStream.value).toBe("llm");
  });

  it("a cancelled rerun keeps the last check and drops its late answer", async () => {
    const h = useLLMDataHealth();
    getDataHealth.mockResolvedValueOnce(response());
    await h.fetchHealth("org", params);
    const late = Promise.withResolvers<unknown>();
    getDataHealth.mockReturnValueOnce(late.promise);
    const pending = h.fetchHealth("org", { ...params, refresh: true });

    h.cancel();
    expect(h.loading.value).toBe(false);
    late.resolve({ data: { ...response().data, checked_at: 99 } });
    await pending;
    expect(h.health.value?.checked_at).toBe(1);
    expect(h.loading.value).toBe(false);
  });

  it("a cancelled rerun of a failed check still says it failed", async () => {
    const h = useLLMDataHealth();
    getDataHealth.mockRejectedValueOnce({ isAxiosError: true, response: { status: 404 } });
    await h.fetchHealth("org", params);
    getDataHealth.mockReturnValueOnce(new Promise(() => {}));
    void h.fetchHealth("org", { ...params, refresh: true });
    expect(h.error.value).toBe(false);

    h.cancel();
    expect([h.error.value, h.unsupported.value]).toEqual([true, true]);
  });

  it("a check shows only while the page names the view it was asked for", async () => {
    const named = ref("view a");
    const h = useLLMDataHealth((view) => view.key === named.value);
    getDataHealth.mockResolvedValueOnce(response());
    await h.fetchHealth("org", params, { viewKey: "view a" });
    expect(h.health.value).not.toBeNull();

    named.value = "view b";
    expect(h.health.value).toBeNull();
    getDataHealth.mockReturnValue(new Promise(() => {}));
    void h.fetchHealth("org", { ...params, agent: "b" }, { viewKey: "view b" });
    void h.fetchHealth("org", { ...params, agent: "b", refresh: true }, { viewKey: "view b" });
    h.cancel();
    expect(h.health.value).toBeNull();
    expect(h.checkedWindow.value).toBeNull();
    expect(h.loading.value).toBe(false);

    // Back on the view of the check, before anything was asked for it again.
    named.value = "view a";
    expect(h.health.value?.checked_at).toBe(1);
  });

  it("a page filter asks for no new check, and a Cancel under it keeps the one shown", async () => {
    const h = useLLMDataHealth();
    getDataHealth.mockResolvedValueOnce(response());
    await h.fetchHealth("org", params, { viewKey: "no filter" });
    await h.fetchHealth("org", params, { viewKey: "filtered" });
    expect(getDataHealth).toHaveBeenCalledTimes(1);

    getDataHealth.mockReturnValueOnce(new Promise(() => {}));
    void h.fetchHealth(
      "org",
      { ...params, end_time: 600_000, refresh: true },
      { viewKey: "filtered" },
    );
    h.cancel();
    expect(h.health.value?.checked_at).toBe(1);
    expect(h.checkedWindow.value).toEqual({ start: 1, end: 2 });
  });

  it("a cancelled check of a moved window puts the last check back", async () => {
    const h = useLLMDataHealth();
    getDataHealth.mockResolvedValueOnce(response());
    await h.fetchHealth("org", params);
    getDataHealth.mockReturnValueOnce(new Promise(() => {}));
    void h.fetchHealth("org", { ...params, start_time: 120_000, end_time: 240_000 });
    expect(h.health.value).toBeNull();

    h.cancel();
    expect(h.health.value?.checked_at).toBe(1);
    expect(h.checkedWindow.value).toEqual({ start: 1, end: 2 });
  });

  it("after a cancelled check of a moved window, samples come from the restored scope", async () => {
    const h = useLLMDataHealth();
    getDataHealth.mockResolvedValueOnce(response(["t1"]));
    await h.fetchHealth("org", { ...params, include_samples: true });
    getDataHealth.mockReturnValueOnce(new Promise(() => {}));
    void h.fetchHealth("org", { ...params, start_time: 120_000, end_time: 240_000 });
    expect(h.samples.value).toBeNull();

    h.cancel();
    expect(h.samples.value).toEqual({ missing_session_id: ["t1"], zero_duration_spans: [] });
  });

  it("a cancelled check fetches samples for the restored scope, not the cancelled one", async () => {
    const h = useLLMDataHealth();
    getDataHealth.mockResolvedValueOnce(response());
    await h.fetchHealth("org", params);
    getDataHealth.mockReturnValueOnce(new Promise(() => {}));
    void h.fetchHealth("org", { ...params, start_time: 120_000, end_time: 240_000 });

    h.cancel();
    getDataHealth.mockResolvedValueOnce(response(["t1"]));
    await h.fetchSamples();
    expect(getDataHealth.mock.calls[2]).toEqual([
      "org",
      { ...params, include_samples: true },
      expect.any(AbortSignal),
    ]);
    expect(h.samples.value).toEqual({ missing_session_id: ["t1"], zero_duration_spans: [] });
  });

  it("invalid input clears the answer and drops a request still in flight", async () => {
    const h = useLLMDataHealth();
    const late = Promise.withResolvers<unknown>();
    getDataHealth.mockReturnValueOnce(late.promise);
    const pending = h.fetchHealth("org", params);

    await h.fetchHealth("org", { ...params, stream_name: "" });
    late.resolve(response());
    await pending;
    expect(h.health.value).toBeNull();
    expect(h.checkedWindow.value).toBeNull();
    expect(h.loading.value).toBe(false);
  });

  it("aborts in-flight requests on supersede, cancel, and reset, and ignores abort errors", async () => {
    const h = useLLMDataHealth();
    getDataHealth.mockReturnValueOnce(new Promise(() => {}));
    void h.fetchHealth("org", params);
    const firstSignal = getDataHealth.mock.calls[0][2] as AbortSignal;
    expect(firstSignal.aborted).toBe(false);

    const aborted = Promise.withResolvers<unknown>();
    getDataHealth.mockReturnValueOnce(aborted.promise);
    const pending = h.fetchHealth("org", { ...params, agent: "b" });
    expect(firstSignal.aborted).toBe(true);
    const secondSignal = getDataHealth.mock.calls[1][2] as AbortSignal;

    h.cancel();
    expect(secondSignal.aborted).toBe(true);
    aborted.reject(Object.assign(new Error("aborted"), { name: "CanceledError" }));
    await pending;
    expect(h.error.value).toBe(false);

    getDataHealth.mockReturnValueOnce(new Promise(() => {}));
    void h.fetchHealth("org", { ...params, agent: "c" });
    const thirdSignal = getDataHealth.mock.calls[2][2] as AbortSignal;
    h.reset();
    expect(thirdSignal.aborted).toBe(true);
  });

  it("asks again for a picked window that only rounds to the minutes of the last one", async () => {
    const h = useLLMDataHealth();
    getDataHealth.mockResolvedValue(response());
    await h.fetchHealth("org", { ...params, start_time: 60_000, end_time: 180_000 });
    await h.fetchHealth("org", { ...params, start_time: 60_500, end_time: 180_500 });
    expect(getDataHealth).toHaveBeenCalledTimes(2);
    expect(h.checkedWindow.value).toEqual({ start: 60_500, end: 180_500 });
  });

  it("serves a relative window from the cache within the same minute unless refresh is true", async () => {
    const h = useLLMDataHealth();
    const relative = { isRelative: true };
    const wide = { ...params, start_time: 60_000, end_time: 180_000 };
    getDataHealth.mockResolvedValueOnce(response());
    await h.fetchHealth("org", wide, relative);
    expect(getDataHealth).toHaveBeenCalledTimes(1);

    await h.fetchHealth("org", { ...params, start_time: 60_500, end_time: 180_500 }, relative);
    expect(getDataHealth).toHaveBeenCalledTimes(1);
    expect(h.checkedWindow.value).toEqual({ start: 60_000, end: 180_000 });

    getDataHealth.mockResolvedValueOnce({ data: { ...response().data, checked_at: 2 } });
    await h.fetchHealth("org", { ...wide, refresh: true }, relative);
    expect(getDataHealth).toHaveBeenCalledTimes(2);
    expect(h.health.value?.checked_at).toBe(2);
  });

  it("uses exact keys for relative windows under a minute, aborts samples on cancel when idle, and drops purged writes", async () => {
    const h = useLLMDataHealth();
    const base = 1_700_000_000_000_000;
    getDataHealth.mockResolvedValueOnce(response());
    const relative = { isRelative: true };
    const first = { ...params, start_time: base, end_time: base + 10_000_000 };
    await h.fetchHealth("org", first, relative);
    getDataHealth.mockResolvedValueOnce({ data: { ...response().data, checked_at: 2 } });
    const second = { ...params, start_time: base + 20_000_000, end_time: base + 30_000_000 };
    await h.fetchHealth("org", second, relative);
    expect(getDataHealth).toHaveBeenCalledTimes(2);

    getDataHealth.mockReturnValueOnce(new Promise(() => {}));
    void h.fetchSamples();
    const sampleSignal = getDataHealth.mock.calls[2][2] as AbortSignal;
    h.cancel();
    expect(sampleSignal.aborted).toBe(true);

    const pending = Promise.withResolvers<unknown>();
    getDataHealth.mockReturnValueOnce(pending.promise);
    const req = h.fetchHealth("org", { ...params, start_time: 60_000, end_time: 180_000 });
    purgeAllQueries();
    pending.resolve({ data: { ...response().data, checked_at: 99 } });
    await req;
    getDataHealth.mockResolvedValueOnce({ data: { ...response().data, checked_at: 100 } });
    const next = useLLMDataHealth();
    await next.fetchHealth("org", { ...params, start_time: 60_000, end_time: 180_000 });
    expect(next.health.value?.checked_at).toBe(100);
  });
});
