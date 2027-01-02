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
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { queryClient } from "@/composables/query/queryClient";
import i18n from "@/locales";
import users from "@/services/users";
import { axiosReply } from "@/test/unit/helpers/mockService";
import store from "@/test/unit/helpers/store";
import IncidentOwnerPicker from "./IncidentOwnerPicker.vue";
import { byTest } from "./incidentHeader.fixtures";

vi.mock("@/services/users", () => ({ default: { orgUsers: vi.fn() } }));

const ME = store.state.userInfo.email as string;
const zoe = { email: "zoe@example.com", first_name: "Zoe", last_name: "Lin" };
const crowd = (size: number) =>
  Array.from({ length: size }, (_, i) => ({
    email: `p${i}@example.com`,
    first_name: `Person ${i}`,
  }));

describe("IncidentOwnerPicker", () => {
  let wrapper: VueWrapper;

  const openPicker = async (people: unknown[], owner = "") => {
    vi.mocked(users.orgUsers).mockResolvedValue(axiosReply({ data: people }));
    return openMenu(owner);
  };
  const openMenu = async (owner = "") => {
    wrapper = mount(IncidentOwnerPicker, {
      props: { orgId: "default", owner, updating: false },
      global: { plugins: [i18n, store] },
      attachTo: document.body,
    });
    await wrapper.find('[data-test="incident-owner-btn"]').trigger("click");
    await flushPromises();
  };
  const click = async (test: string) => {
    byTest(test)!.click();
    await flushPromises();
  };

  beforeEach(() => {
    queryClient.clear();
    vi.mocked(users.orgUsers).mockReset();
  });
  afterEach(() => {
    wrapper.unmount();
    document.body.innerHTML = "";
  });

  it("reads the people once, for the owner's name and for the menu", async () => {
    vi.mocked(users.orgUsers).mockResolvedValue(axiosReply({ data: [zoe] }));
    wrapper = mount(IncidentOwnerPicker, {
      props: { orgId: "default", owner: "", updating: false },
      global: { plugins: [i18n, store] },
    });
    await flushPromises();
    expect(wrapper.text()).toContain("No owner");
    await wrapper.setProps({ owner: "zoe@example.com" });
    expect(wrapper.text()).toContain("Owner: Zoe Lin");
    await wrapper.setProps({ owner: "gone@example.com" });
    expect(wrapper.text()).toContain("Owner: gone");
    await wrapper.find('[data-test="incident-owner-btn"]').trigger("click");
    await flushPromises();
    expect(users.orgUsers).toHaveBeenCalledTimes(1);
  });

  it("offers the viewer first, then the others", async () => {
    await openPicker([zoe, { email: ME }]);
    const items = [...byTest("incident-owner-menu")!.querySelectorAll('[role="menuitemradio"]')];
    expect(items.map((item) => item.getAttribute("data-test"))).toEqual([
      "incident-owner-me",
      "incident-owner-person-zoe@example.com",
    ]);
    expect(byTest("incident-owner-remove")).toBeNull();

    await click("incident-owner-me");
    expect(wrapper.emitted("owner")).toEqual([[ME]]);
  });

  it("picks another person", async () => {
    await openPicker([zoe]);
    await click("incident-owner-person-zoe@example.com");
    expect(wrapper.emitted("owner")).toEqual([["zoe@example.com"]]);
  });

  it("removes the owner, and writes nothing when the same person is picked again", async () => {
    await openPicker([zoe], "zoe@example.com");
    expect(wrapper.text()).toContain("Owner: Zoe Lin");
    const person = byTest("incident-owner-person-zoe@example.com")!;
    expect(person.getAttribute("aria-checked")).toBe("true");
    person.click();
    await flushPromises();
    expect(wrapper.emitted("owner")).toBeUndefined();

    await wrapper.find('[data-test="incident-owner-btn"]').trigger("click");
    await flushPromises();
    await click("incident-owner-remove");
    expect(wrapper.emitted("owner")).toEqual([[""]]);
  });

  it("still offers the viewer in an organization of one", async () => {
    await openPicker([{ email: ME }]);
    expect(byTest("incident-owner-me")).not.toBeNull();
    expect(byTest("incident-owner-people-note")!.textContent).toContain("only person");
    expect(byTest("incident-owner-search")).toBeNull();
  });

  it("still offers the viewer when the list fails, and reads it again on retry", async () => {
    vi.mocked(users.orgUsers).mockRejectedValue(new Error("down"));
    await openMenu();
    await vi.waitFor(() => expect(byTest("incident-owner-retry")).not.toBeNull(), 10_000);
    expect(byTest("incident-owner-me")).not.toBeNull();

    vi.mocked(users.orgUsers).mockResolvedValue(axiosReply({ data: [zoe] }));
    await click("incident-owner-retry");
    expect(byTest("incident-owner-retry")).toBeNull();
    expect(byTest("incident-owner-person-zoe@example.com")).not.toBeNull();
  }, 15_000);

  it("says what an owner changes", async () => {
    await openPicker([zoe]);
    expect(byTest("incident-owner-note")!.textContent).toContain(
      "stays open when its alerts recover",
    );
  });

  it("caps a long list, says so, and searches all of it", async () => {
    await openPicker(crowd(60));
    const shown = () => document.body.querySelectorAll('[data-test^="incident-owner-person-"]');
    expect(shown()).toHaveLength(50);
    expect(byTest("incident-owner-people-note")!.textContent).toContain("10 more people");

    const input = byTest("incident-owner-menu")!.querySelector("input")!;
    input.value = "p59@";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(shown()).toHaveLength(1));
    input.value = "nobody";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(shown()).toHaveLength(0));
    expect(byTest("incident-owner-people-note")!.textContent).toContain("No match");
  });

  it("reaches the search box and the list from the keyboard", async () => {
    await openPicker(crowd(9));
    const input = byTest("incident-owner-menu")!.querySelector("input")!;
    const press = (key: string, target: Element) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event;
    };
    byTest("incident-owner-me")!.focus();
    press("p", byTest("incident-owner-me")!);
    expect(document.activeElement).toBe(input);

    press("ArrowDown", input);
    expect(document.activeElement).toBe(byTest("incident-owner-person-p0@example.com"));

    input.focus();
    press("Escape", input);
    await flushPromises();
    expect(byTest("incident-owner-menu")).toBeNull();
  });
});
