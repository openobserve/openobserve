// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { computed, defineComponent, h, ref } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { queryClient } from "@/composables/query/queryClient";
import { alertKeys } from "@/services/alerts.querykeys";
import { useAlertEditHeader, type AlertEditHeader } from "./useAlertEditHeader";

const createMute = vi.fn();
const endMute = vi.fn();
const downtimesEnabled = ref(true);
let listRows: Record<string, unknown>[] = [];
let detail: Record<string, unknown> | undefined;
let historyHits: Record<string, unknown>[] = [];
let historyRead: () => Promise<unknown> = async () => ({ hits: historyHits });
const trigger = vi.fn();
const toastSpy = vi.fn();

vi.mock("@/composables/alerts/useAlertActions", () => ({
  useAlertActions: () => ({ createMute, endMute, pending: computed(() => false) }),
}));
vi.mock("@/composables/downtimes/useDowntimesEnabled", () => ({
  useDowntimesEnabled: () => computed(() => downtimesEnabled.value),
}));
vi.mock("@/composables/downtimes/useViewerTimezone", () => ({
  useViewerTimezone: () => computed(() => "UTC"),
}));
vi.mock("@/composables/query", () => ({ useOrgId: () => computed(() => "default") }));
vi.mock("@/composables/security/useSecurityAccess", () => ({
  useSecurityAccess: () => ({ loaded: { value: true }, canEnter: { value: false } }),
}));
vi.mock("@/services/alerts.queries", () => ({
  alertsListQuery: (org: string, folder: string, name: string) => ({
    queryKey: ["alerts-test", org, folder, name],
    queryFn: async () => listRows,
  }),
  alertDetailQuery: (org: string, id: string) => ({
    queryKey: ["alert-detail-test", org, id],
    queryFn: async () => detail ?? {},
  }),
  alertHistoryQuery: (org: string, query: Record<string, unknown>) => ({
    queryKey: ["alert-history-test", org, query.alert_id],
    queryFn: () => historyRead(),
    retry: false,
  }),
  toggleAlertStateMutation: () => ({
    mutationFn: async (vars: { enabled: boolean }) => ({ data: { enabled: vars.enabled } }),
  }),
}));
vi.mock("@/services/alerts", () => ({
  default: {
    trigger_alert: (...args: unknown[]) => trigger(...args),
    clone_by_id: async () => ({ data: {} }),
  },
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: (o: unknown) => toastSpy(o) }));

const host = (
  onEnabledSaved?: (enabled: boolean) => void,
  folderId: string | undefined = "f1",
  onEnabledSaving?: () => Promise<void>,
) => {
  let api: AlertEditHeader | null = null;
  mount(
    defineComponent({
      setup() {
        api = useAlertEditHeader({
          alertId: () => "a1",
          name: () => "errors",
          folderId: () => folderId,
          onEnabledSaving,
          onEnabledSaved,
        });
        return () => h("div");
      },
    }),
  );
  return () => api!;
};

// 2026-10-30 14:00:00 UTC in microseconds.
const ENDS_AT = Date.UTC(2026, 9, 30, 14, 0, 0) * 1000;

describe("useAlertEditHeader", () => {
  beforeEach(() => {
    createMute.mockReset();
    endMute.mockReset();
    trigger.mockReset();
    toastSpy.mockReset();
    downtimesEnabled.value = true;
    listRows = [];
    detail = undefined;
    historyHits = [];
    historyRead = async () => ({ hits: historyHits });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(ENDS_AT / 1000 - 3_600_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("is not muted until a mute lands, then reads Muted until HH:MM", async () => {
    createMute.mockResolvedValue({ downtime_id: "dt1", version: 1, ends_at: ENDS_AT });
    const api = host();
    await flushPromises();
    expect(api().muted.value).toBeNull();
    expect(await api().muteFor(3600)).toBe(true);
    expect(createMute).toHaveBeenCalledWith(
      { alertId: "a1", name: "errors", folderId: "f1" },
      { minutes: 60 },
    );
    expect(api().muted.value).toEqual({ id: "dt1", ends_at: ENDS_AT, version: 1 });
    expect(api().mutedUntilText.value).toBe("Muted until 14:00");
  });

  it("lets a list read that started after a local mute decide again", async () => {
    createMute.mockResolvedValue({ downtime_id: "dt1", version: 1, ends_at: ENDS_AT });
    const api = host();
    await flushPromises();
    await api().muteFor(3600);
    expect(api().muted.value?.id).toBe("dt1");
    listRows = [{ alert_id: "a1", enabled: true, active_downtime: null }];
    api().refresh();
    await flushPromises();
    expect(api().muted.value).toBeNull();
  });

  it("stops reading Muted once the mute's end time passes", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(ENDS_AT / 1000 - 60_000);
    createMute.mockResolvedValue({ downtime_id: "dt1", version: 1, ends_at: ENDS_AT });
    const api = host();
    await api().muteFor(60);
    expect(api().muted.value?.id).toBe("dt1");
    vi.advanceTimersByTime(61_000);
    expect(api().muted.value).toBeNull();
    expect(api().mutedUntilText.value).toBe("");
  });

  it("Unmute cancels the mute through the alert route and clears the state", async () => {
    createMute.mockResolvedValue({ downtime_id: "dt1", version: 1, ends_at: ENDS_AT });
    endMute.mockResolvedValue("ok");
    const api = host();
    await api().muteFor(3600);
    expect(await api().unmute()).toBe(true);
    expect(endMute).toHaveBeenCalledWith(
      { alertId: "a1", name: "errors", folderId: "f1" },
      { id: "dt1", ends_at: ENDS_AT, version: 1 },
    );
    expect(api().muted.value).toBeNull();
  });

  it("stays unmuted when the mute is refused", async () => {
    createMute.mockResolvedValue(null);
    const api = host();
    expect(await api().muteFor(1800)).toBe(false);
    expect(api().muted.value).toBeNull();
  });

  it("reads an alert-wide mute and the last outcome from the list row", async () => {
    listRows = [
      {
        alert_id: "a1",
        enabled: true,
        last_outcome: "firing",
        active_downtime: { id: "dt9", ends_at: ENDS_AT, version: 2 },
      },
    ];
    const api = host();
    await flushPromises();
    expect(api().muted.value).toEqual({ id: "dt9", ends_at: ENDS_AT, version: 2 });
    expect(api().state.value).toEqual({ kind: "outcome", value: "firing" });
  });

  it.each([
    [[], { kind: "notRun" }],
    [
      [
        { timestamp: 1, status: "normal" },
        { timestamp: 2, status: "firing" },
      ],
      { kind: "outcome", value: "firing" },
    ],
  ])("without a recorded outcome, chips the newest check in history (%j)", async (hits, state) => {
    listRows = [{ alert_id: "a1", enabled: true }];
    historyHits = hits;
    const api = host();
    await flushPromises();
    expect(api().state.value).toEqual(state);
  });

  // The row is a rollup of the checks; when it and Recent checks describe one check, the check's record decides.
  it.each([
    ["the check's record for the same check", 10_000_050, "pending", "normal"],
    ["the row when it is a later check", 20_000_000, "firing", "firing"],
  ])("chips %s", async (_, outcomeAt, rowOutcome, chip) => {
    listRows = [
      { alert_id: "a1", enabled: true, last_outcome: rowOutcome, last_outcome_at: outcomeAt },
    ];
    historyHits = [{ timestamp: 10_000_000, status: "normal" }];
    const api = host();
    await flushPromises();
    expect(api().state.value).toEqual({ kind: "outcome", value: chip });
  });

  it("does not treat a group mute as muting the whole alert", async () => {
    listRows = [
      {
        alert_id: "a1",
        enabled: true,
        active_downtime: { id: "dt9", ends_at: ENDS_AT, alert_groups: [{ key: "g" }] },
      },
    ];
    const api = host();
    await flushPromises();
    expect(api().muted.value).toBeNull();
  });

  it("chips a disabled alert as disabled whatever it last did", async () => {
    listRows = [{ alert_id: "a1", enabled: false, last_outcome: "firing" }];
    const api = host();
    await flushPromises();
    expect(api().state.value).toEqual({ kind: "disabled" });
  });

  it("an alert opened without its folder shows its saved disabled state", async () => {
    detail = { enabled: false, folder_id: "f1" };
    const api = host(undefined, undefined);
    await flushPromises();
    expect(api().enabled.value).toBe(false);
    expect(api().state.value).toEqual({ kind: "disabled" });
  });

  it("exposes the downtimes gate", () => {
    downtimesEnabled.value = false;
    const api = host();
    expect(api().muteEnabled.value).toBe(false);
  });

  it("fires through the trigger call and says when nothing ran", async () => {
    trigger.mockResolvedValue({ data: { ineligible: true, message: "not eligible" } });
    const api = host();
    await api().fireNow();
    expect(trigger).toHaveBeenCalledWith("default", "a1", "f1");
    expect(toastSpy).toHaveBeenCalledWith({ variant: "warning", message: "not eligible" });
  });

  it("says when the alert fired but a delivery failed", async () => {
    trigger.mockResolvedValue({ data: { warning: "webhook returned 502" } });
    const api = host();
    await api().fireNow();
    expect(toastSpy).toHaveBeenCalledWith({ variant: "warning", message: "webhook returned 502" });
  });

  it("says nothing about past runs while the reads that know are pending, failed or unavailable", async () => {
    historyRead = () => new Promise(() => {});
    listRows = [{ alert_id: "a1", enabled: true }];
    const pendingApi = host();
    await flushPromises();
    expect(pendingApi().state.value).toBeNull();
    queryClient.clear();

    listRows = [];
    detail = { enabled: true, is_real_time: true };
    const realtime = host();
    await flushPromises();
    expect(realtime().state.value).toBeNull();
    detail = undefined;
    listRows = [{ alert_id: "a1", enabled: true }];
    queryClient.clear();

    historyRead = async () => {
      throw new Error("down");
    };
    const failed = host();
    await flushPromises();
    expect(failed().state.value).toBeNull();
    queryClient.clear();

    historyRead = async () => ({ hits: [] });
    listRows = [{ alert_id: "a1", enabled: true, status_unavailable: true }];
    const unavailable = host();
    await flushPromises();
    expect(unavailable().state.value).toBeNull();
    queryClient.clear();

    listRows = [{ alert_id: "a1", enabled: true }];
    const never = host();
    await flushPromises();
    expect(never().state.value).toEqual({ kind: "notRun" });
  });

  it("a pause and a clone mark the cached lists stale, so the next page reads them again", async () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const marked = () =>
      invalidate.mock.calls.some(
        ([f]) =>
          JSON.stringify(f?.queryKey) === JSON.stringify(alertKeys.all("default")) &&
          f?.refetchType === "none",
      );
    const api = host();
    await flushPromises();
    await api().toggleEnabled();
    expect(marked()).toBe(true);
    invalidate.mockClear();
    expect(await api().clone("copy")).toBe(true);
    expect(marked()).toBe(true);
  });

  it("names the day a later mute ends, and a mute that ends when the alert clears", async () => {
    const downtime = { id: "dt1", ends_at: ENDS_AT + 24 * 3_600_000_000, version: 1 };
    listRows = [{ alert_id: "a1", enabled: true, active_downtime: downtime }];
    const later = host();
    await flushPromises();
    expect(later().mutedUntilText.value).toBe("Muted until Oct 31, 14:00");
    queryClient.clear();
    listRows = [
      { alert_id: "a1", enabled: true, active_downtime: { ...downtime, end_on_clear: "alert" } },
    ];
    const clears = host();
    await flushPromises();
    expect(clears().mutedUntilText.value).toBe("Muted until it clears · 24 h at most");
  });

  it("a second click while the first still waits sends nothing", async () => {
    let letGo = () => {};
    const saved = vi.fn();
    const api = host(saved, "f1", () => new Promise<void>((done) => (letGo = done)));
    await flushPromises();
    const first = api().toggleEnabled();
    await flushPromises();
    expect(api().pending.value).toBe(true);
    await api().toggleEnabled();
    letGo();
    await first;
    expect(saved.mock.calls).toEqual([[false]]);
    expect(api().pending.value).toBe(false);
  });

  it("stays busy until the form has read the version this click wrote", async () => {
    let letGo = () => {};
    const api = host(() => new Promise<void>((done) => (letGo = done)));
    await flushPromises();
    const first = api().toggleEnabled();
    await flushPromises();
    expect(api().pending.value).toBe(true);
    letGo();
    await first;
    expect(api().pending.value).toBe(false);
  });

  it("toggles enabled through the state mutation", async () => {
    listRows = [{ alert_id: "a1", enabled: true }];
    const api = host();
    await flushPromises();
    await api().toggleEnabled();
    expect(api().enabled.value).toBe(false);
  });

  it("hands the saved state to the form so a later save keeps it", async () => {
    listRows = [{ alert_id: "a1", enabled: true }];
    const onEnabledSaved = vi.fn();
    const api = host(onEnabledSaved);
    await flushPromises();
    await api().toggleEnabled();
    expect(onEnabledSaved).toHaveBeenCalledWith(false);
    expect(api().state.value).toEqual({ kind: "disabled" });
    await api().toggleEnabled();
    expect(onEnabledSaved).toHaveBeenLastCalledWith(true);
  });
});
