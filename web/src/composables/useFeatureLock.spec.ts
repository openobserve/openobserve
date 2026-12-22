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

import { afterEach, describe, expect, it, vi } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h, nextTick, ref, type Ref } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { createStore } from "vuex";
import i18n from "@/locales";
import { usageBlockEnd } from "@/utils/featureGate";
import {
  isPageLocked,
  markLicenseDenial,
  provideFeatureLock,
  useFeatureLock,
  useLicenseLock,
  useLicenseLocks,
  useLockedDisabled,
  type FeatureLock,
} from "./useFeatureLock";
import FeatureLockBoundary from "@/components/common/FeatureLockBoundary.vue";
import FeatureLockExempt from "@/components/common/FeatureLockExempt.vue";
import OPageHeader from "@/lib/core/PageHeader/OPageHeader.vue";
import { toast, toastRecords, dismissAll } from "@/lib/feedback/Toast/useToast";
import { addLicenseDeniedError, clearLicenseDenials } from "@/composables/useLicenseDenials";

let wrapper: VueWrapper | undefined;

const mountWithLock = (feature: Ref<string | null> | null) => {
  let seen: FeatureLock | undefined;
  let disabled: Ref<boolean> | undefined;
  const Child = defineComponent({
    setup() {
      seen = useFeatureLock();
      disabled = useLockedDisabled(() => false);
      return () => null;
    },
  });
  const Parent = defineComponent({
    setup() {
      if (feature) provideFeatureLock(feature);
      return () => h(Child);
    },
  });
  wrapper = mount(Parent);
  return { lock: () => seen!, disabled: () => disabled!.value };
};

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  dismissAll();
  clearLicenseDenials();
});

describe("useFeatureLock", () => {
  it("is unlocked with no provider above", () => {
    const { lock, disabled } = mountWithLock(null);
    expect(lock().locked.value).toBe(false);
    expect(lock().feature.value).toBeNull();
    expect(disabled()).toBe(false);
    expect(isPageLocked()).toBe(false);
  });

  it("locks descendants while the provider names a feature, and follows it", async () => {
    const feature = ref<string | null>("synthetics");
    const { lock, disabled } = mountWithLock(feature);
    expect(lock().locked.value).toBe(true);
    expect(lock().feature.value).toBe("synthetics");
    expect(disabled()).toBe(true);
    expect(isPageLocked()).toBe(true);

    feature.value = null;
    await nextTick();
    expect(lock().locked.value).toBe(false);
    expect(disabled()).toBe(false);
    expect(isPageLocked()).toBe(false);
  });

  it("releases the page lock when the provider unmounts", () => {
    mountWithLock(ref("oncall"));
    expect(isPageLocked()).toBe(true);
    wrapper!.unmount();
    wrapper = undefined;
    expect(isPageLocked()).toBe(false);
  });

  it("ignores every denial while the page is locked, and warns once it is free", () => {
    const feature = ref<string | null>("synthetics");
    mountWithLock(feature);
    addLicenseDeniedError(["synthetics"]);
    addLicenseDeniedError(["alerts"]);
    addLicenseDeniedError([]);
    expect(toastRecords).toHaveLength(0);

    feature.value = null;
    addLicenseDeniedError(["synthetics"]);
    expect(toastRecords.map((r) => r.variant)).toEqual(["warning"]);

    // One notice per distinct feature set per page.
    addLicenseDeniedError(["synthetics"]);
    expect(toastRecords).toHaveLength(1);
  });

  it("drops error toasts just after a denial, then only those repeating its message", () => {
    // Fake time far in the past, so the marked denial cannot reach later tests run on real time.
    vi.useFakeTimers({ now: 0 });
    markLicenseDenial({ response: { data: { message: "Synthetics is not licensed" } } });
    toast({ variant: "error", message: "Request failed with status code 403" as never });
    toast({ variant: "success", message: "Saved" as never });
    toast({ variant: "info", message: "Heads up" as never });
    expect(toastRecords.map((r) => r.message)).toEqual(["Saved", "Heads up"]);

    vi.advanceTimersByTime(2000);
    toast({ variant: "error", message: "Synthetics is not licensed" as never });
    toast({ variant: "error", message: "Something else failed" as never });
    expect(toastRecords.map((r) => r.message)).toEqual([
      "Saved",
      "Heads up",
      "Something else failed",
    ]);
    vi.useRealTimers();
  });

  it("shows an error toast on a locked page when no denial preceded it", () => {
    mountWithLock(ref("synthetics"));
    toast({ variant: "error", message: "A new version is available, refresh" as never });
    expect(toastRecords.map((r) => r.message)).toEqual(["A new version is available, refresh"]);
  });
});

describe("OPageHeader on a locked page", () => {
  it("puts a labelled lock right after the title text", async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/", component: { template: "<div />" } }],
    });
    await router.push("/");
    const Locked = defineComponent({
      setup() {
        provideFeatureLock(ref("alerts"));
        return () => h(OPageHeader, { title: "Downtimes", subtitle: "Muted alerts" } as never);
      },
    });
    wrapper = mount(Locked, { global: { plugins: [i18n, router] } });
    const lock = wrapper.get('[data-test="app-page-header-locked"]');
    expect(lock.attributes("aria-label")).toBe("Locked: needs alerts");
    expect(lock.element.previousElementSibling?.tagName).toBe("H1");
  });
});

describe("FeatureLockBoundary", () => {
  const mountBoundary = (feature: string | null, onClick: () => void) => {
    wrapper = mount(FeatureLockBoundary, {
      props: { feature },
      slots: { default: () => h("button", { "data-test": "raw", onClick }, "Go") },
    });
    return wrapper;
  };

  it("swallows clicks on controls that are not O2 primitives while locked", async () => {
    let clicks = 0;
    const boundary = mountBoundary("synthetics", () => clicks++);
    expect(boundary.classes()).toContain("feature-locked-content");
    await boundary.get('[data-test="raw"]').trigger("click");
    expect(clicks).toBe(0);
  });

  it("blocks drops but lets pointerdown, right-click and read-only keys through", () => {
    const boundary = mountBoundary("synthetics", () => {});
    const raw = boundary.get('[data-test="raw"]').element;
    const fire = (event: Event) => {
      raw.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const key = (init: KeyboardEventInit, target: Element = raw) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(fire(new Event("drop", { bubbles: true, cancelable: true }))).toBe(true);
    expect(fire(new Event("dragover", { bubbles: true, cancelable: true }))).toBe(true);
    expect(fire(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))).toBe(false);
    let reached = false;
    raw.addEventListener("pointerdown", () => (reached = true));
    raw.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(reached).toBe(true);
    expect(key({ key: "Enter" })).toBe(true);
    expect(key({ key: "c", ctrlKey: true })).toBe(false);
    expect(key({ key: "s", metaKey: true })).toBe(true);
    expect(key({ key: " " }, boundary.element)).toBe(false);
    expect(key({ key: " " })).toBe(true);
  });

  it("leaves navigation inside FeatureLockExempt live while the page stays locked", async () => {
    let clicks = 0;
    let seen: FeatureLock | undefined;
    const Probe = defineComponent({
      setup() {
        seen = useFeatureLock();
        return () => h("button", { "data-test": "nav", onClick: () => clicks++ }, "Users");
      },
    });
    wrapper = mount(FeatureLockBoundary, {
      props: { feature: "rbac" },
      slots: { default: () => h(FeatureLockExempt, () => h(Probe)) },
    });
    expect(seen!.locked.value).toBe(false);
    await wrapper.get('[data-test="nav"]').trigger("click");
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    wrapper.get('[data-test="nav"]').element.dispatchEvent(enter);
    expect(clicks).toBe(1);
    expect(enter.defaultPrevented).toBe(false);
    expect(isPageLocked()).toBe(true);
  });

  it("is a plain wrapper when nothing is locked", async () => {
    let clicks = 0;
    const boundary = mountBoundary(null, () => clicks++);
    expect(boundary.classes()).not.toContain("feature-locked-content");
    await boundary.get('[data-test="raw"]').trigger("click");
    expect(clicks).toBe(1);
  });
});

describe("useLicenseLock", () => {
  const licenseLockOf = (key: string, zoConfig: Record<string, unknown>) => {
    let result: ReturnType<typeof useLicenseLock> | undefined;
    const Probe = defineComponent({
      setup() {
        result = useLicenseLock(key);
        return () => null;
      },
    });
    const store = createStore({ state: () => ({ zoConfig }) });
    wrapper = mount(Probe, { global: { plugins: [i18n, store] } });
    return result!;
  };

  it("is locked when the license marks the feature locked, with the display name in the reason", () => {
    const { locked, lockedReason } = licenseLockOf("dashboards", {
      features: { dashboards: "locked" },
      feature_names: { dashboards: "Dashboards Pro" },
    });
    expect(locked.value).toBe(true);
    expect(lockedReason.value).toContain("Dashboards Pro");
  });

  it("falls back to the key in the reason when the display name is missing", () => {
    const { lockedReason } = licenseLockOf("reports", { features: { reports: "locked" } });
    expect(lockedReason.value).toContain("reports");
  });

  it("is not locked when the feature is enabled", () => {
    const { locked } = licenseLockOf("dashboards", { features: { dashboards: "enabled" } });
    expect(locked.value).toBe(false);
  });

  it("is not locked when the feature is hidden: hiding is the caller's own state", () => {
    const { locked } = licenseLockOf("dashboards", { features: { dashboards: "hidden" } });
    expect(locked.value).toBe(false);
  });

  it("is not locked when the backend sends no key for the feature", () => {
    expect(licenseLockOf("dashboards", { features: {} }).locked.value).toBe(false);
    wrapper?.unmount();
    expect(licenseLockOf("dashboards", {}).locked.value).toBe(false);
  });
});

describe("useLicenseLocks", () => {
  const licenseLocksOf = (zoConfig: Record<string, unknown>) => {
    let result: ReturnType<typeof useLicenseLocks> | undefined;
    const Probe = defineComponent({
      setup() {
        result = useLicenseLocks();
        return () => null;
      },
    });
    const store = createStore({ state: () => ({ zoConfig }) });
    wrapper = mount(Probe, { global: { plugins: [i18n, store] } });
    return result!;
  };

  it("locks only the runtime keys the license marks locked", () => {
    const { isLocked } = licenseLocksOf({
      features: { logs: "locked", metrics: "enabled", traces: "hidden" },
    });
    expect(isLocked("logs")).toBe(true);
    expect(isLocked("metrics")).toBe(false);
    expect(isLocked("traces")).toBe(false);
  });

  it("never locks a null key, the key of a stream type the license does not cover", () => {
    const { isLocked } = licenseLocksOf({ features: { logs: "locked" } });
    expect(isLocked(null)).toBe(false);
    expect(isLocked(undefined)).toBe(false);
  });

  it("names the feature in the reason", () => {
    const { lockedReason } = licenseLocksOf({
      features: { traces: "locked" },
      feature_names: { traces: "Traces" },
    });
    expect(lockedReason("traces")).toContain("Traces");
  });

  it("says a usage-limit lock is paused until the block ends, not that the feature is missing", () => {
    const until = (Date.now() + 3 * 3_600_000) * 1000;
    const { lockedReason } = licenseLocksOf({
      features: { traces: "locked" },
      feature_names: { traces: "Traces" },
      feature_locks: { traces: "usage_limit" },
      contract_usage_block: { meters: ["ingestion"], until },
    });
    expect(lockedReason("traces")).toBe(
      `Paused: usage limit reached until ${usageBlockEnd(until)}`,
    );
  });

  it("says paused without a time when the block's end is unknown", () => {
    const { lockedReason } = licenseLocksOf({
      features: { traces: "locked" },
      feature_locks: { traces: "usage_limit" },
    });
    expect(lockedReason("traces")).toBe("Paused: usage limit reached");
  });

  it("keeps the missing-feature wording for a contract lock", () => {
    const { lockedReason } = licenseLocksOf({
      features: { oncall: "locked" },
      feature_names: { oncall: "On-call" },
      feature_locks: { oncall: "contract" },
    });
    expect(lockedReason("oncall")).toBe("Locked: needs On-call");
  });
});
