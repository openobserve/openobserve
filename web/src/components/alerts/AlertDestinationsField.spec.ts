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

import { describe, it, expect, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { defineComponent } from "vue";
import { createStore } from "vuex";
import config from "@/aws-exports";
import i18n from "@/locales";
import AlertDestinationsField from "./AlertDestinationsField.vue";

vi.mock("@/aws-exports", () => ({
  default: { isEnterprise: "true", isCloud: "false" },
}));

vi.mock("vue-router", () => ({
  useRouter: () => ({ resolve: () => ({ href: "" }) }),
}));

const TargetsStub = defineComponent({
  name: "AlertTargetsSelect",
  props: ["placeholder", "autoResolveOptions", "autoResolves"],
  emits: ["refresh", "update:autoResolves"],
  template: "<div />",
});

function mountField(props: Record<string, unknown> = {}, zoConfig: Record<string, unknown> = {}) {
  const store = createStore({
    state: {
      selectedOrganization: { identifier: "test-org" },
      zoConfig,
    },
  });
  return mount(AlertDestinationsField, {
    props: { destinations: [], destinationOptions: [], ...props },
    global: {
      plugins: [i18n, store],
      stubs: { AlertTargetsSelect: TargetsStub, OIcon: true, OTooltip: true },
    },
  });
}

it("asks the parent for destinations on refresh", () => {
  const wrapper = mountField();
  wrapper.findComponent(TargetsStub).vm.$emit("refresh");
  expect(wrapper.emitted("refresh")).toHaveLength(1);
});

describe("AlertDestinationsField status line", () => {
  const NOTE = '[data-test="alert-settings-destinations-note"]';
  const STATUS = '[data-test="alert-settings-destinations-status"]';
  const ERROR = '[data-test="alert-settings-destinations-error"]';
  const t = i18n.global.t as any;

  it("is not marked required", () => {
    expect(mountField().text()).not.toContain("*");
  });

  it("renders as a setting row when asked, keeping its label and status line", () => {
    const wrapper = mountField({ settingRow: true, notifiesNobody: true, showStatus: true });
    const row = wrapper.findComponent({ name: "OSettingRow" });
    expect(row.exists()).toBe(true);
    expect(row.props("label")).toBe(t("alerts.destination"));
    expect(row.props("fill")).toBe(true);
    expect(wrapper.find(NOTE).exists()).toBe(true);
  });

  it("keeps its own side label when not a setting row", () => {
    expect(mountField().findComponent({ name: "OSettingRow" }).exists()).toBe(false);
  });

  it("says no destination is notified when the alert has nowhere to send", () => {
    const wrapper = mountField({ notifiesNobody: true, showStatus: true });
    expect(wrapper.find(NOTE).text()).toBe(t("alerts.alertSettings.noDestinationNote"));
    expect(wrapper.find(STATUS).exists()).toBe(false);
  });

  it("says a target is required, not optional, when the caller requires one", () => {
    const wrapper = mountField({ notifiesNobody: true, showStatus: true, targetRequired: true });
    expect(wrapper.find(NOTE).text()).toBe(
      "Required. With no destination, this alert reaches no one.",
    );
  });

  it("a required field that already sends somewhere names its targets as before", () => {
    const wrapper = mountField({
      destinations: ["ops-slack"],
      showStatus: true,
      targetRequired: true,
    });
    expect(wrapper.find(STATUS).text()).toBe(
      t("alerts.alertSettings.sendsToStatus", { targets: "ops-slack" }),
    );
  });

  it("names a single destination", () => {
    const wrapper = mountField({ destinations: ["ops-slack"], showStatus: true });
    expect(wrapper.find(STATUS).text()).toBe(
      t("alerts.alertSettings.sendsToStatus", { targets: "ops-slack" }),
    );
    expect(wrapper.find(NOTE).exists()).toBe(false);
  });

  it("counts several destinations", () => {
    const wrapper = mountField({ destinations: ["a", "b"], showStatus: true });
    expect(wrapper.find(STATUS).text()).toBe(
      t("alerts.alertSettings.sendsToStatus", { targets: "2 destinations" }),
    );
  });

  // The team lives on the Advanced tab, so the picker cannot show it.
  it("names the on-call team only when one is set and on-call is on", () => {
    const sendsToTeam = t("alerts.alertSettings.sendsToStatus", {
      targets: t("alerts.alertSettings.oncallTeamTarget"),
    });
    expect(
      mountField({ showStatus: true, oncallTeam: "tm" }, { oncall_enabled: true })
        .find(STATUS)
        .text(),
    ).toBe(sendsToTeam);
  });

  describe("locked on-call team in the status line", () => {
    const LOCK_ONCALL = '[data-test="alert-settings-destinations-lock-oncall"]';
    const features = (locked: string[]) => ({
      features: Object.fromEntries(locked.map((key) => [key, "locked"])),
      feature_names: { oncall: "On-Call" },
    });

    it("shows the on-call lock for a kept team, and no claim that it pages", () => {
      const status = mountField(
        { showStatus: true, oncallTeam: "tm" },
        { ...features(["oncall"]), oncall_enabled: false },
      ).find(STATUS);
      expect(status.text()).toBe("Locked: needs On-Call");
      expect(status.find(LOCK_ONCALL).exists()).toBe(true);
    });

    it("shows no on-call lock on an OSS build, which has no on-call to upgrade to", () => {
      config.isEnterprise = "false";
      try {
        const status = mountField(
          { showStatus: true, oncallTeam: "tm" },
          { ...features(["oncall"]), oncall_enabled: false },
        ).find(STATUS);
        expect(status.find(LOCK_ONCALL).exists()).toBe(false);
      } finally {
        config.isEnterprise = "true";
      }
    });

    it("keeps the sentence for a destination beside a locked team", () => {
      const status = mountField(
        { showStatus: true, destinations: ["slack-critical"], oncallTeam: "tm" },
        { ...features(["oncall"]), oncall_enabled: false },
      ).find(STATUS);
      expect(status.text().replace(/\s+/g, " ")).toBe(
        `${t("alerts.alertSettings.sendsToStatus", { targets: "slack-critical" })} Locked: needs On-Call`,
      );
    });

    it("shows no lock for a locked feature the alert does not use", () => {
      const status = mountField(
        { showStatus: true, destinations: ["slack-critical"] },
        features(["oncall"]),
      ).find(STATUS);
      expect(status.find(LOCK_ONCALL).exists()).toBe(false);
    });

    it("gives an operator-off team the no-destination note and no lock", () => {
      const status = mountField({ showStatus: true, oncallTeam: "tm" }, { oncall_enabled: false });
      expect(status.find(STATUS).text()).toBe(t("alerts.alertSettings.noDestinationNote"));
    });
  });

  describe("AutoResolves in the status line", () => {
    const AUTORESOLVES = [
      { label: "Restart payments pods", value: "s1" },
      { label: "Scale checkout workers", value: "s-scale" },
    ];

    it("names a single picked AutoResolve beside a destination", () => {
      const wrapper = mountField({
        showStatus: true,
        destinations: ["ops-slack"],
        autoResolveOptions: AUTORESOLVES,
        autoResolves: ["s-scale"],
      });
      expect(wrapper.find(STATUS).text()).toBe(
        t("alerts.alertSettings.sendsToStatus", {
          targets: "ops-slack and Scale checkout workers",
        }),
      );
    });

    it("counts several picked AutoResolves", () => {
      const wrapper = mountField({
        showStatus: true,
        autoResolveOptions: AUTORESOLVES,
        autoResolves: ["s1", "s-scale"],
      });
      expect(wrapper.find(STATUS).text()).toBe(
        t("alerts.alertSettings.sendsToStatus", { targets: "2 AutoResolves" }),
      );
    });

    it("leaves out picks while the group is not offered", () => {
      const wrapper = mountField({ showStatus: true, autoResolves: ["s1"] });
      expect(wrapper.find(STATUS).text()).toBe(t("alerts.alertSettings.noDestinationNote"));
    });
  });

  it("hands the AutoResolve group to the picker and its changes to the parent", () => {
    const options = [{ label: "Restart payments pods", value: "s1" }];
    const wrapper = mountField({ autoResolveOptions: options, autoResolves: ["s1"] });
    const picker = wrapper.findComponent(TargetsStub);
    expect(picker.props("autoResolveOptions")).toEqual(options);
    expect(picker.props("autoResolves")).toEqual(["s1"]);
    picker.vm.$emit("update:autoResolves", []);
    expect(wrapper.emitted("update:autoResolves")).toEqual([[[]]]);
  });

  it("stays quiet unless asked, as on the recovery field", () => {
    const wrapper = mountField({ notifiesNobody: true });
    expect(wrapper.find(NOTE).exists()).toBe(false);
    expect(wrapper.find(STATUS).exists()).toBe(false);
  });

  it("passes the placeholder to the picker", () => {
    const wrapper = mountField({ placeholder: "No destination" });
    expect(wrapper.findComponent(TargetsStub).props("placeholder")).toBe("No destination");
  });

  // focusOnFirstError finds the tab that owns an invalid field by its [role="alert"] message.
  it("renders an error instead of the status, as [role=alert]", () => {
    const wrapper = mountField({ notifiesNobody: true, showStatus: true, error: "bad" });
    expect(wrapper.find(ERROR).attributes("role")).toBe("alert");
    expect(wrapper.find(NOTE).exists()).toBe(false);
  });
});
