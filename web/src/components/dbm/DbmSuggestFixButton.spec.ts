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

import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { createStore } from "vuex";

import config from "@/aws-exports";
import i18n from "@/locales";
import { raw } from "@/types/i18n";

import DbmSuggestFixButton from "./DbmSuggestFixButton.vue";

const mountButton = (features: Record<string, string>, ai_enabled = true) =>
  mount(DbmSuggestFixButton, {
    props: { label: raw("Suggest fix") },
    global: {
      plugins: [i18n, createStore({ state: { zoConfig: { features, ai_enabled } } })],
    },
  });

describe("DbmSuggestFixButton", () => {
  const edition = { isEnterprise: config.isEnterprise, isCloud: config.isCloud };
  afterEach(() => Object.assign(config, edition));

  it("shows the locked button on an Enterprise build whose license lacks the assistant", async () => {
    config.isEnterprise = "true";
    const wrapper = mountButton({ ai_assistant: "locked" });
    await flushPromises();
    expect(wrapper.find('[data-test="dbm-suggest-fix-locked"]').exists()).toBe(true);
  });

  it("shows the live button when the assistant is licensed", async () => {
    config.isEnterprise = "true";
    const wrapper = mountButton({ ai_assistant: "enabled" });
    await flushPromises();
    expect(wrapper.find('[data-test="dbm-suggest-fix"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="dbm-suggest-fix-locked"]').exists()).toBe(false);
  });

  it("renders nothing on an OSS build even though its backend reports the assistant locked", async () => {
    config.isEnterprise = "false";
    config.isCloud = "false";
    const wrapper = mountButton({ ai_assistant: "locked" });
    await flushPromises();
    expect(wrapper.find("button").exists()).toBe(false);
    expect(wrapper.find('[data-test="dbm-suggest-fix-locked"]').exists()).toBe(false);
  });
});
