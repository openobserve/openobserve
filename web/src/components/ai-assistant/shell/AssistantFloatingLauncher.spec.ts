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
import { afterEach, describe, expect, it } from "vitest";

import i18n from "@/locales";
import store from "@/test/unit/helpers/store";

import AssistantFloatingLauncher, {
  type AssistantFloatingLauncherProps,
} from "./AssistantFloatingLauncher.vue";

const mountTray = (props: Partial<AssistantFloatingLauncherProps> = {}) =>
  mount(AssistantFloatingLauncher, {
    props: {
      othersCount: 0,
      othersSignal: null,
      othersShown: true,
      expanded: false,
      ...props,
    },
    global: { plugins: [i18n, store] },
    attachTo: document.body,
  });

describe("AssistantFloatingLauncher", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("shows the Threads chip only with chats off screen, and toggles the list from it", async () => {
    expect(mountTray().find('[data-test="assistant-launcher-toggle"]').exists()).toBe(false);
    const hidden = mountTray({ othersCount: 2, othersShown: false });
    expect(hidden.find('[data-test="assistant-launcher-toggle"]').exists()).toBe(false);
    const wrapper = mountTray({ othersCount: 2, othersSignal: "working", expanded: true });
    const toggle = wrapper.get('[data-test="assistant-launcher-toggle"]');
    expect(toggle.attributes("aria-expanded")).toBe("true");
    expect(toggle.get('[data-test="assistant-launcher-count"]').text()).toBe("2");
    await toggle.trigger("click");
    expect(wrapper.emitted("toggle")).toHaveLength(1);
  });
});
