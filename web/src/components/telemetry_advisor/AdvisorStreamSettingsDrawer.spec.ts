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

import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { queryClient } from "@/composables/query/queryClient";
import SchemaIndex from "@/components/logstream/schema.vue";
import { telemetryAdvisorKeys } from "@/services/telemetry_advisor.querykeys";
import AdvisorStreamSettingsDrawer from "./AdvisorStreamSettingsDrawer.vue";

vi.mock("@/components/logstream/schema.vue", () => ({
  default: { name: "SchemaIndex", props: ["modelValue", "open", "initialTab"], template: "<i />" },
}));

describe("AdvisorStreamSettingsDrawer", () => {
  it("opens the settings on the asked tab and refreshes the advisor when it closes", async () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = mount(AdvisorStreamSettingsDrawer, {
      props: {
        stream: "app",
        streamType: "logs",
        orgId: "acme",
        tab: "configuration",
        open: false,
      },
    });
    expect(wrapper.findComponent(SchemaIndex).exists()).toBe(false);

    await wrapper.setProps({ open: true });
    const drawer = wrapper.getComponent(SchemaIndex);
    expect(drawer.props("modelValue")).toEqual({ name: "app", schema: [], stream_type: "logs" });
    expect(drawer.props("initialTab")).toBe("configuration");

    drawer.vm.$emit("close");
    expect(wrapper.emitted("update:open")).toEqual([[false]]);
    await wrapper.setProps({ open: false });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: telemetryAdvisorKeys.results("acme") });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: telemetryAdvisorKeys.stream("acme", "logs", "app"),
    });
    wrapper.unmount();
    invalidate.mockRestore();
  });
});
