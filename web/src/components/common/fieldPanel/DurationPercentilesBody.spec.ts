// Copyright 2026 OpenObserve Inc.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";

const percentilesMock = vi.hoisted(() => ({
  fetchPercentiles: vi.fn(),
  cancelFetch: vi.fn(),
}));

const SHOWN = { p25: 1000, p50: 2000, p75: 3000, p95: 4000, p99: 5000, max: 6000 };
const NONE = { p25: null, p50: null, p75: null, p95: null, p99: null, max: null };

const state = vi.hoisted(() => ({
  percentiles: null as unknown as { value: Record<string, number | null> },
  isLoading: null as unknown as { value: boolean },
  errMsg: null as unknown as { value: string },
}));

vi.mock("@/composables/useDurationPercentiles", async () => {
  const { ref } = await import("vue");
  state.percentiles = ref({});
  state.isLoading = ref(false);
  state.errMsg = ref("");
  return {
    default: () => ({
      ...state,
      fetchPercentiles: percentilesMock.fetchPercentiles,
      cancelFetch: percentilesMock.cancelFetch,
    }),
  };
});

import DurationPercentilesBody from "./DurationPercentilesBody.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";

const request = (overrides: Record<string, unknown> = {}) => ({
  streamName: "default",
  streamType: "traces",
  startTime: 100,
  endTime: 200,
  whereClause: "",
  ...overrides,
});

describe("DurationPercentilesBody", () => {
  let wrapper: VueWrapper;

  beforeEach(() => {
    vi.clearAllMocks();
    state.percentiles.value = { ...SHOWN };
    state.isLoading.value = false;
    state.errMsg.value = "";
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  it("fetches the percentiles for the request on mount", () => {
    wrapper = mount(DurationPercentilesBody, { props: { request: request() } });
    expect(percentilesMock.fetchPercentiles).toHaveBeenCalledWith(
      { streamName: "default", startTime: 100, endTime: 200, whereClause: "" },
      expect.any(Function),
    );
  });

  it("cancels and fetches again when only the time range changes", async () => {
    wrapper = mount(DurationPercentilesBody, { props: { request: request() } });
    percentilesMock.fetchPercentiles.mockClear();
    percentilesMock.cancelFetch.mockClear();
    await wrapper.setProps({ request: request({ startTime: 300, endTime: 400 }) });
    await nextTick();
    expect(percentilesMock.cancelFetch).toHaveBeenCalledTimes(1);
    expect(percentilesMock.fetchPercentiles).toHaveBeenCalledWith(
      expect.objectContaining({ startTime: 300, endTime: 400 }),
      expect.any(Function),
    );
  });

  it("does not refetch when the parent passes an equal request as a new object", async () => {
    wrapper = mount(DurationPercentilesBody, { props: { request: request() } });
    percentilesMock.fetchPercentiles.mockClear();
    percentilesMock.cancelFetch.mockClear();
    await wrapper.setProps({ request: request() });
    await nextTick();
    expect(percentilesMock.cancelFetch).not.toHaveBeenCalled();
    expect(percentilesMock.fetchPercentiles).not.toHaveBeenCalled();
  });

  it("writes the microsecond value, not a unit string, into the filter", async () => {
    wrapper = mount(DurationPercentilesBody, { props: { request: request() } });
    await wrapper.find('[data-test="field-panel-duration-gte-p95"]').trigger("click");
    await wrapper.find('[data-test="field-panel-duration-lte-max"]').trigger("click");
    expect(wrapper.emitted("add-filter")).toEqual([["duration>=4000"], ["duration<=6000"]]);
    expect(wrapper.find('[data-test="field-panel-duration-gte-max"]').exists()).toBe(false);
  });

  it("gives each bound button a hover tooltip that matches its accessible name", () => {
    wrapper = mount(DurationPercentilesBody, { props: { request: request() } });
    for (const testId of ["field-panel-duration-gte-p95", "field-panel-duration-lte-max"]) {
      const button = wrapper.find(`[data-test="${testId}"]`);
      const tip = button.findComponent(OTooltip);
      expect(tip.exists()).toBe(true);
      expect(tip.props("content")).toBe(button.attributes("aria-label"));
    }
  });

  it("cancels the fetch when it unmounts", () => {
    wrapper = mount(DurationPercentilesBody, { props: { request: request() } });
    percentilesMock.cancelFetch.mockClear();
    wrapper.unmount();
    expect(percentilesMock.cancelFetch).toHaveBeenCalledTimes(1);
  });

  it("asks an identical request again when it is another attempt", async () => {
    wrapper = mount(DurationPercentilesBody, { props: { request: request() } });
    percentilesMock.fetchPercentiles.mockClear();
    await wrapper.setProps({ request: request({ attempt: 1 }) });
    expect(percentilesMock.fetchPercentiles).toHaveBeenCalledTimes(1);
  });

  it("stops a refresh without asking again when the request goes back to the numbers shown", async () => {
    wrapper = mount(DurationPercentilesBody, { props: { request: request() } });
    percentilesMock.fetchPercentiles.mock.calls[0][1]();
    await wrapper.setProps({ request: request({ whereClause: "a = 1" }) });
    percentilesMock.fetchPercentiles.mockClear();
    percentilesMock.cancelFetch.mockClear();
    state.errMsg.value = "boom";
    await wrapper.setProps({ request: request() });
    expect(percentilesMock.cancelFetch).toHaveBeenCalledTimes(1);
    expect(percentilesMock.fetchPercentiles).not.toHaveBeenCalled();
    expect(state.errMsg.value).toBe("");
  });

  it("reports that it is gone", () => {
    wrapper = mount(DurationPercentilesBody, { props: { request: request() } });
    wrapper.unmount();
    expect(wrapper.emitted("load-state")).toEqual([[null]]);
  });

  it("reports when it starts loading and how that ended", async () => {
    wrapper = mount(DurationPercentilesBody, { props: { request: request() } });
    state.isLoading.value = true;
    await nextTick();
    state.isLoading.value = false;
    state.errMsg.value = "boom";
    await nextTick();
    expect(wrapper.emitted("load-state")).toEqual([
      [{ isLoading: true, hasValues: true, errMsg: "" }],
      [{ isLoading: false, hasValues: true, errMsg: "boom" }],
    ]);
  });

  it("reports the first numbers it paints while it is still loading", async () => {
    state.percentiles.value = { ...NONE };
    state.isLoading.value = true;
    wrapper = mount(DurationPercentilesBody, { props: { request: request() } });
    state.percentiles.value = { ...SHOWN };
    await nextTick();
    expect(wrapper.emitted("load-state")).toEqual([
      [{ isLoading: true, hasValues: true, errMsg: "" }],
    ]);
  });

  it("stops loading when its field turns failed on the same request, not when the request changed too", async () => {
    wrapper = mount(DurationPercentilesBody, {
      props: { request: request(), status: "refreshing" },
    });
    state.isLoading.value = true;
    percentilesMock.cancelFetch.mockClear();
    percentilesMock.fetchPercentiles.mockClear();
    await wrapper.setProps({ status: "failed" });
    expect(percentilesMock.cancelFetch).toHaveBeenCalledTimes(1);
    expect(percentilesMock.fetchPercentiles).not.toHaveBeenCalled();
    expect(state.errMsg.value).toBe("Failed to load percentiles");
    await wrapper.setProps({ status: "refreshing", request: request({ attempt: 1 }) });
    percentilesMock.cancelFetch.mockClear();
    percentilesMock.fetchPercentiles.mockClear();
    await wrapper.setProps({ status: "failed", request: request({ attempt: 2 }) });
    expect(percentilesMock.cancelFetch).toHaveBeenCalledTimes(1);
    expect(percentilesMock.fetchPercentiles).toHaveBeenCalledTimes(1);
  });

  it("dims the numbers and names their status, with the spinner only while there are none", async () => {
    wrapper = mount(DurationPercentilesBody, { props: { request: request(), status: "stale" } });
    const list = () => wrapper.find('[data-test="field-panel-duration-list"]');
    const text = () => wrapper.find('[data-test="field-panel-duration-status"]');
    expect(text().text()).toBe("Counts from an earlier run");
    expect(list().classes()).toContain("opacity-60");
    state.isLoading.value = true;
    await wrapper.setProps({ status: "refreshing" });
    expect(text().text()).toBe("Updating counts…");
    expect(list().exists()).toBe(true);
    state.percentiles.value = { ...NONE };
    await nextTick();
    expect(list().exists()).toBe(false);
    expect(wrapper.findComponent(OSpinner).exists()).toBe(true);
    await wrapper.setProps({ status: null });
    expect(text().exists()).toBe(false);
  });
});
