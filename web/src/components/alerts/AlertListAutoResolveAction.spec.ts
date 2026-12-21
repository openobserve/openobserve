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

import { afterEach, describe, expect, it } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { raw } from "@/types/i18n";
import AlertListAutoResolveAction from "./AlertListAutoResolveAction.vue";

const SCHEDULED_ONLY = "AutoResolve starts from scheduled alerts.";
const LOCKED = raw("Anomaly detection is not in your license.");
const BUTTON = '[data-test="alert-list-Gateway 5xx-autoresolve"]';

let wrapper: VueWrapper | undefined;

const mountAction = (props: Record<string, unknown> = {}) => {
  wrapper = mount(AlertListAutoResolveAction, {
    props: { name: "Gateway 5xx", ...props },
    global: {
      plugins: [i18n],
      // The item is read here, not opened: outside a menu the real one has no context.
      stubs: props.menu || props.triage ? { ODropdownItem: true } : {},
      renderStubDefaultSlot: true,
    },
  });
  return wrapper;
};

afterEach(() => wrapper?.unmount());

describe("AlertListAutoResolveAction", () => {
  it("is a wrench button named AutoResolve that opens on a click", async () => {
    const w = mountAction();

    expect(w.find(BUTTON).attributes("aria-label")).toBe("AutoResolve");
    expect(w.findComponent(OTooltip).props("content")).toBe("AutoResolve");
    await w.find(BUTTON).trigger("click");
    expect(w.emitted("open")).toHaveLength(1);
  });

  it.each([
    ["a row that cannot start one", { unsupported: true }, SCHEDULED_ONLY],
    ["a row whose Edit is locked", { lockedReason: LOCKED }, LOCKED],
    [
      "a locked row that also cannot start one",
      { unsupported: true, lockedReason: LOCKED },
      LOCKED,
    ],
  ])("is disabled with the reason on %s", async (_case, props, reason) => {
    const w = mountAction(props);

    expect(w.find(BUTTON).attributes("disabled")).toBeDefined();
    expect(w.findComponent(OTooltip).props("content")).toBe(reason);
    await w.find(BUTTON).trigger("click");
    expect(w.emitted("open")).toBeUndefined();
  });

  it("is the ⋮ menu's item on a narrow screen, under the same rules", () => {
    const open = mountAction({ menu: true }).findComponent(ODropdownItem);
    expect(open.props("disabled")).toBe(false);
    expect(open.attributes("data-test")).toBe("alert-list-Gateway 5xx-autoresolve-menu");
    expect(open.classes()).toContain("md:hidden");
    open.vm.$emit("select");
    expect(wrapper?.emitted("open")).toHaveLength(1);
    wrapper?.unmount();

    const blocked = mountAction({ menu: true, unsupported: true }).findComponent(ODropdownItem);
    expect(blocked.props("disabled")).toBe(true);
    expect(blocked.props("description")).toBe(SCHEDULED_ONLY);
  });

  it("is the ⋮ menu's Triage item at every width, which opens on a select", () => {
    const w = mountAction({ triage: true });
    const item = w.findComponent(ODropdownItem);

    expect(w.text()).toBe("Triage with AutoResolve");
    expect(item.attributes("data-test")).toBe("alert-list-Gateway 5xx-autoresolve-triage");
    expect(item.classes()).not.toContain("md:hidden");
    expect(item.props("disabled")).toBe(false);
    item.vm.$emit("select");
    expect(w.emitted("open")).toHaveLength(1);
  });

  it.each([
    ["a row that cannot start one", { unsupported: true }, SCHEDULED_ONLY],
    ["a row whose Edit is locked", { lockedReason: LOCKED }, LOCKED],
  ])("the Triage item is disabled with the reason on %s", (_case, props, reason) => {
    const item = mountAction({ triage: true, ...props }).findComponent(ODropdownItem);

    expect(item.props("disabled")).toBe(true);
    expect(item.props("description")).toBe(reason);
  });
});
