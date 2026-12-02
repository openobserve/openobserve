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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import { mockMonitorHttp } from "@/test/unit/mockData/synthetics";

// ── Mock vue-i18n ─────────────────────────────────────────────────────────
vi.mock("vue-i18n", () => ({
  useI18n: vi.fn(() => ({
    t: (key: string) => key,
  })),
}));

import OSplitter from "@/lib/core/Splitter/OSplitter.vue";
import { VARIABLES_SPLITTER_LIMITS } from "@/composables/synthetics/useCheckWizardUi";
import CheckConfigure from "./CheckConfigure.vue";

// ── Child Component Stubs ─────────────────────────────────────────────────
const CheckDetailsStub = {
  props: [
    "check",
    "folders",
    "validationErrors",
    "targetLabel",
    "targetPlaceholder",
    "targetHint",
    "variableSuggestions",
  ],
  emits: ["update:check"],
  template:
    '<div class="check-details-stub" :data-test="$attrs[\'data-test\']" :data-url="check.url"><slot /></div>',
};
const CheckAuthNetworkStub = {
  props: ["check"],
  emits: ["update:check"],
  template: '<div class="check-auth-network-stub" :data-test="$attrs[\'data-test\']" />',
};
const CheckScheduleStub = {
  props: ["check"],
  emits: ["update:check"],
  template: '<div class="check-schedule-stub" :data-test="$attrs[\'data-test\']" />',
};
const CheckAlertsStub = {
  props: ["check", "destinations"],
  emits: ["update:check", "refresh:destinations"],
  template: '<div class="check-alerts-stub" :data-test="$attrs[\'data-test\']" />',
};
const CheckLocationsStub = {
  props: ["check", "locations"],
  emits: ["update:check"],
  template: '<div class="check-locations-stub" :data-test="$attrs[\'data-test\']" />',
};
const CheckBrowserDevicesStub = {
  props: ["check", "browsers", "devices"],
  emits: ["update:check"],
  template: '<div class="check-browser-devices-stub" :data-test="$attrs[\'data-test\']" />',
};
const CheckRUMStub = {
  props: ["check", "checkType"],
  emits: ["update:check"],
  template: '<div class="check-rum-stub" :data-test="$attrs[\'data-test\']" />',
};
const CheckCaptureStub = {
  props: ["check"],
  emits: ["update:check"],
  template: '<div class="check-capture-stub" :data-test="$attrs[\'data-test\']" />',
};
const CheckVariablesPanelStub = {
  props: ["check"],
  emits: ["update:check", "close"],
  template:
    '<div class="check-variables-panel-stub" data-test="synthetics-check-variables-panel" />',
};

const STUBS = {
  CheckDetails: CheckDetailsStub,
  CheckAuthNetwork: CheckAuthNetworkStub,
  CheckSchedule: CheckScheduleStub,
  CheckAlerts: CheckAlertsStub,
  CheckLocations: CheckLocationsStub,
  CheckBrowserDevices: CheckBrowserDevicesStub,
  CheckRUM: CheckRUMStub,
  CheckCapture: CheckCaptureStub,
  CheckVariablesPanel: CheckVariablesPanelStub,
};

function mountConfigure(props: Record<string, unknown> = {}) {
  return mount(CheckConfigure, {
    props: { check: { ...mockMonitorHttp }, ...props },
    global: { stubs: STUBS },
  }) as VueWrapper;
}

describe("CheckConfigure", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  // ── Initial Render ───────────────────────────────────────────────────────
  describe("initial render", () => {
    beforeEach(() => {
      wrapper = mountConfigure();
    });

    it("should mount without errors", () => {
      expect(wrapper.exists()).toBe(true);
    });

    it("should render CheckDetails child component", () => {
      const details = wrapper.find('[data-test="synthetics-check-configure-details"]');
      expect(details.exists()).toBe(true);
    });

    it("should render CheckAuthNetwork for browser check type", () => {
      const authNetwork = wrapper.find('[data-test="synthetics-check-configure-auth-network"]');
      expect(authNetwork.exists()).toBe(true);
    });

    it("should render CheckSchedule child component", () => {
      const schedule = wrapper.find('[data-test="synthetics-check-configure-schedule"]');
      expect(schedule.exists()).toBe(true);
    });

    it("should render CheckAlerts child component", () => {
      const alerts = wrapper.find('[data-test="synthetics-check-configure-alerts"]');
      expect(alerts.exists()).toBe(true);
    });

    it("should render CheckLocations child component", () => {
      const locations = wrapper.find('[data-test="synthetics-check-configure-locations"]');
      expect(locations.exists()).toBe(true);
    });

    it("should render CheckBrowserDevices for browser check type", () => {
      const browserDevices = wrapper.find(
        '[data-test="synthetics-check-configure-browser-devices"]',
      );
      expect(browserDevices.exists()).toBe(true);
    });

    it("should render CheckCapture for browser check type", () => {
      const capture = wrapper.find('[data-test="synthetics-check-configure-capture"]');
      expect(capture.exists()).toBe(true);
    });
  });

  // ── Check Prop Passing ───────────────────────────────────────────────────
  describe("check prop passing", () => {
    it("should pass check prop to CheckDetails", () => {
      const check = { ...mockMonitorHttp, url: "https://custom-test.com/health" };
      wrapper = mountConfigure({ check });

      const details = wrapper.find('[data-test="synthetics-check-configure-details"]');
      expect(details.attributes("data-url")).toBe("https://custom-test.com/health");
    });
  });

  // ── Emit Events ──────────────────────────────────────────────────────────
  describe("emit events", () => {
    it("should emit update:check when CheckDetails emits update:check", async () => {
      wrapper = mountConfigure();

      const details = wrapper.findComponent(CheckDetailsStub);
      await details.vm.$emit("update:check", { ...mockMonitorHttp, name: "Updated" });
      await flushPromises();

      expect(wrapper.emitted("update:check")).toBeTruthy();
      expect(wrapper.emitted("update:check")?.[0][0]).toEqual({
        ...mockMonitorHttp,
        name: "Updated",
      });
    });

    it("should emit refresh:destinations when CheckAlerts emits refresh:destinations", async () => {
      wrapper = mountConfigure();

      const alerts = wrapper.findComponent(CheckAlertsStub);
      await alerts.vm.$emit("refresh:destinations");
      await flushPromises();

      expect(wrapper.emitted("refresh:destinations")).toBeTruthy();
    });
  });

  // ── checkType Variations ─────────────────────────────────────────────────
  describe("checkType variations", () => {
    it("should hide CheckAuthNetwork for tcp check type", () => {
      wrapper = mountConfigure({ checkType: "tcp", check: { ...mockMonitorHttp } });

      const authNetwork = wrapper.find(".check-auth-network-stub");
      expect(authNetwork.exists()).toBe(false);
    });

    it("should hide CheckAuthNetwork for tls check type", () => {
      wrapper = mountConfigure({ checkType: "tls", check: { ...mockMonitorHttp } });

      const authNetwork = wrapper.find(".check-auth-network-stub");
      expect(authNetwork.exists()).toBe(false);
    });

    it("should hide CheckAuthNetwork for ssh check type", () => {
      wrapper = mountConfigure({ checkType: "ssh", check: { ...mockMonitorHttp } });

      const authNetwork = wrapper.find(".check-auth-network-stub");
      expect(authNetwork.exists()).toBe(false);
    });

    it("should hide CheckBrowserDevices for http check type", () => {
      wrapper = mountConfigure({ checkType: "http", check: { ...mockMonitorHttp } });

      const browserDevices = wrapper.find(".check-browser-devices-stub");
      expect(browserDevices.exists()).toBe(false);
    });

    it("should hide CheckCapture for http check type", () => {
      wrapper = mountConfigure({ checkType: "http", check: { ...mockMonitorHttp } });

      const capture = wrapper.find(".check-capture-stub");
      expect(capture.exists()).toBe(false);
    });

    it("should show CheckAuthNetwork for http check type", () => {
      wrapper = mountConfigure({ checkType: "http", check: { ...mockMonitorHttp } });

      const authNetwork = wrapper.find('[data-test="synthetics-check-configure-auth-network"]');
      expect(authNetwork.exists()).toBe(true);
    });

    it("should show the variables panel for browser check type", () => {
      wrapper = mountConfigure({ checkType: "browser", check: { ...mockMonitorHttp } });

      const panel = wrapper.find('[data-test="synthetics-check-variables-panel"]');
      expect(panel.exists()).toBe(true);
    });

    it("should hide the variables panel for tcp check type", () => {
      wrapper = mountConfigure({ checkType: "tcp", check: { ...mockMonitorHttp } });

      const panel = wrapper.find('[data-test="synthetics-check-variables-panel"]');
      expect(panel.exists()).toBe(false);
    });
  });

  // ── Optional Props ───────────────────────────────────────────────────────
  describe("optional props", () => {
    it("should accept and pass folders prop to CheckDetails", () => {
      const folders = [{ folderId: "f1", name: "Production", description: "Prod folder" }];
      wrapper = mountConfigure({ folders });

      const details = wrapper.findComponent(CheckDetailsStub);
      expect(details.props("folders")).toEqual(folders);
    });

    it("should accept and pass destinations to CheckAlerts", () => {
      const destinations = ["dest-1", "dest-2"];
      wrapper = mountConfigure({ destinations });

      const alerts = wrapper.findComponent(CheckAlertsStub);
      expect(alerts.props("destinations")).toEqual(destinations);
    });

    it("should pass variableSuggestions to CheckDetails, and nothing when absent", () => {
      wrapper = mountConfigure();
      expect(wrapper.findComponent(CheckDetailsStub).props("variableSuggestions")).toBeUndefined();
      wrapper.unmount();

      const variableSuggestions = [
        { name: "BASE_URL", envs: ["prod"], global: false, secret: false, gap: [] },
      ];
      wrapper = mountConfigure({ variableSuggestions });
      expect(wrapper.findComponent(CheckDetailsStub).props("variableSuggestions")).toEqual(
        variableSuggestions,
      );
    });

    it("should accept and pass validationErrors to CheckDetails", () => {
      const validationErrors = { url: "URL is required", name: "Name is required" };
      wrapper = mountConfigure({ validationErrors });

      const details = wrapper.findComponent(CheckDetailsStub);
      expect(details.props("validationErrors")).toEqual(validationErrors);
    });
  });

  // ── Computed targetLabel ─────────────────────────────────────────────────
  describe("target label computed", () => {
    it("should pass host target label for tcp check type", () => {
      wrapper = mountConfigure({ checkType: "tcp", check: { ...mockMonitorHttp } });

      const details = wrapper.findComponent(CheckDetailsStub);
      expect(details.props("targetLabel")).toBe("synthetics.checkDetails.hostTarget");
    });

    it("should pass URL target label for http check type", () => {
      wrapper = mountConfigure({ checkType: "http", check: { ...mockMonitorHttp } });

      const details = wrapper.findComponent(CheckDetailsStub);
      expect(details.props("targetLabel")).toBe("synthetics.checkDetails.urlTarget");
    });

    it("should pass undefined targetLabel for browser check type", () => {
      wrapper = mountConfigure({ checkType: "browser", check: { ...mockMonitorHttp } });

      const details = wrapper.findComponent(CheckDetailsStub);
      expect(details.props("targetLabel")).toBeUndefined();
    });
  });

  // The host decides whether the Starting URL is opened; Configure only passes the word along.
  describe("target hint forwarding", () => {
    it("should forward targetHint to CheckDetails", () => {
      wrapper = mountConfigure({
        checkType: "browser",
        check: { ...mockMonitorHttp },
        targetHint: "synthetics.checkDetails.startingUrlNotOpened",
      });

      const details = wrapper.findComponent(CheckDetailsStub);
      expect(details.props("targetHint")).toBe("synthetics.checkDetails.startingUrlNotOpened");
    });

    it("should pass undefined targetHint when the host gives none", () => {
      wrapper = mountConfigure({ checkType: "browser", check: { ...mockMonitorHttp } });

      expect(wrapper.findComponent(CheckDetailsStub).props("targetHint")).toBeUndefined();
    });
  });

  // A host with its own toggle drives the panel; every other host keeps it always open.
  describe("host-controlled variables panel", () => {
    const PANEL = '[data-test="synthetics-check-variables-panel"]';
    const splitter = (w: VueWrapper) => w.findComponent(OSplitter);

    it("keeps the panel open and the splitter live when the prop is omitted", () => {
      wrapper = mountConfigure({ checkType: "http", check: { ...mockMonitorHttp } });

      expect(wrapper.find(PANEL).exists()).toBe(true);
      expect(splitter(wrapper).props("separator")).toBe(true);
      expect(splitter(wrapper).props("disable")).toBe(false);
      expect(splitter(wrapper).props("limits")).toEqual(VARIABLES_SPLITTER_LIMITS);
    });

    it("hides the panel and hands the form the full width when the host closes it", () => {
      wrapper = mountConfigure({ checkType: "browser", variablesPanelOpen: false });

      expect(wrapper.find(PANEL).exists()).toBe(false);
      expect(splitter(wrapper).props("modelValue")).toBe(100);
      expect(splitter(wrapper).props("limits")).toEqual([100, 100]);
      expect(splitter(wrapper).props("separator")).toBe(false);
      expect(splitter(wrapper).props("disable")).toBe(true);
    });

    it("shows the panel with the shared limits when the host opens it", () => {
      wrapper = mountConfigure({ checkType: "browser", variablesPanelOpen: true });

      expect(wrapper.find(PANEL).exists()).toBe(true);
      expect(splitter(wrapper).props("limits")).toEqual(VARIABLES_SPLITTER_LIMITS);
      expect(splitter(wrapper).props("separator")).toBe(true);
    });

    it("never shows the panel for a check type with no variables, even when opened", () => {
      wrapper = mountConfigure({ checkType: "tcp", variablesPanelOpen: true });

      expect(wrapper.find(PANEL).exists()).toBe(false);
    });

    it("asks the host to close the panel when the panel closes itself", async () => {
      wrapper = mountConfigure({ checkType: "browser", variablesPanelOpen: true });

      await wrapper.findComponent(CheckVariablesPanelStub).vm.$emit("close");

      expect(wrapper.emitted("close-variables-panel")).toHaveLength(1);
    });
  });
});

// ── Playwright script mode (AC 64, 70) ──────────────────────────────────────

describe("CheckConfigure script mode", () => {
  const script = {
    filename: "checkout.spec.ts",
    source: "",
    grep: null,
    env: [],
    signature: null,
    signed_revision: null,
  };
  const scriptStubs = {
    ...STUBS,
    OPopover: { template: '<div><slot name="trigger" /><slot /></div>' },
  };
  function mountScript(props: Record<string, unknown> = {}) {
    return mount(CheckConfigure, {
      props: { check: { ...mockMonitorHttp, script }, scriptMode: true, ...props },
      global: { stubs: scriptStubs },
    }) as VueWrapper;
  }

  it("does not render the auth panel", () => {
    const w = mountScript();
    expect(w.find(".check-auth-network-stub").exists()).toBe(false);
    expect(mountConfigure().find(".check-auth-network-stub").exists()).toBe(true);
    w.unmount();
  });

  it("saves the Test filter as script.grep, with an about popover", async () => {
    const w = mountScript();
    expect(w.find('[data-test="synthetics-script-grep-about-btn"]').exists()).toBe(true);
    await w.find('[data-test="synthetics-script-grep-input"] input').setValue("@smoke");
    const sent = w.emitted("update:check")?.at(-1)?.[0] as any;
    expect(sent.script.grep).toBe("@smoke");
    w.unmount();
  });

  it("refuses a filter of 201 characters", () => {
    const w = mountScript({
      check: { ...mockMonitorHttp, script: { ...script, grep: "x".repeat(201) } },
    });
    expect(w.text()).toContain("synthetics.script.grep.tooLong");
    w.unmount();
  });

  it("makes every Configure field read-only without the Q1 permission", async () => {
    const w = mountScript({ scriptReadOnly: true });
    const fieldset = w.find('[data-test="synthetics-check-configure-fieldset"]');
    expect(fieldset.attributes("disabled")).toBeDefined();
    await w.findComponent(CheckDetailsStub).vm.$emit("update:check", {
      ...mockMonitorHttp,
      name: "Changed",
    });
    expect(w.emitted("update:check")).toBeFalsy();
    w.unmount();
    const editable = mountScript();
    expect(
      editable.find('[data-test="synthetics-check-configure-fieldset"]').attributes("disabled"),
    ).toBeUndefined();
    editable.unmount();
  });
});
