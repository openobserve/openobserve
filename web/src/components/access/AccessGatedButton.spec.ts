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
import i18n from "@/locales";
import AccessGatedButton from "@/components/access/AccessGatedButton.vue";

let wrapper: VueWrapper | null = null;

const mountButton = (props: Record<string, unknown> = {}, onClick = vi.fn()) => {
  wrapper = mount(AccessGatedButton, {
    props: { resource: "functions", variant: "primary", "data-test": "gated-btn", ...props },
    attrs: { onClick },
    slots: { default: "Add function", "icon-left": '<span data-test="gated-icon" />' },
    global: { plugins: [i18n] },
    attachTo: document.body,
  });
  return { button: wrapper.find('[data-test="gated-btn"]'), onClick };
};

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe("AccessGatedButton", () => {
  it.each([false, undefined, ["anomaly_detection"]])(
    "stays enabled when the list was not refused for a role (%j)",
    async (forbidden) => {
      const { button, onClick } = mountButton({ forbidden });
      expect(button.attributes("aria-disabled")).toBeUndefined();
      await button.trigger("click");
      expect(onClick).toHaveBeenCalledTimes(1);
    },
  );

  it("disables and names the missing permission once the list is refused", async () => {
    const { button, onClick } = mountButton({ forbidden: true });

    expect(button.attributes("aria-disabled")).toBe("true");
    await button.trigger("click");
    expect(onClick).not.toHaveBeenCalled();
    expect(button.text()).toContain("You can't create functions");
  });

  it("names what is blocked, the missing read and who to ask, in the tooltip and the screen-reader reason", () => {
    const { button } = mountButton({ forbidden: true });
    const sentence =
      "You can't create functions. Your role is missing the List permission on functions. Ask your administrator for access.";

    expect(button.text()).toContain(sentence);
    const reasonId = button.attributes("aria-describedby") as string;
    expect(document.getElementById(reasonId)?.textContent).toBe(sentence);
  });

  it("names the read that was refused when it is not the resource created", () => {
    const { button } = mountButton({
      forbidden: true,
      resource: "dashboards",
      readResource: "dashboardFolders",
    });

    expect(button.text()).toContain(
      "You can't create dashboards. Your role is missing the List permission on dashboard folders.",
    );
  });

  it("names the resource it was given", () => {
    const { button } = mountButton({ forbidden: true, resource: "enrichmentTables" });
    expect(button.text()).toContain("You can't create enrichment tables");
  });

  it("renders its label and icon slots in both states", () => {
    const { button } = mountButton({ forbidden: true });
    expect(button.text()).toContain("Add function");
    expect(button.find('[data-test="gated-icon"]').exists()).toBe(true);
  });

  it("keeps a caller's own disabled state when the role allows it", () => {
    const { button } = mountButton({ forbidden: false, disabled: true });
    expect(button.attributes("aria-disabled")).toBe("true");
  });
});
