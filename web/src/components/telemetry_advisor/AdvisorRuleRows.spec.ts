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

import { ref, shallowRef } from "vue";
import { mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/locales";
import { b64EncodeUnicode } from "@/utils/zincutils";
import type { CountQuery } from "@/services/telemetry_advisor";
import AdvisorRuleRows from "./AdvisorRuleRows.vue";

type Fake = {
  state: ReturnType<typeof ref<string>>;
  hits: ReturnType<typeof shallowRef<Record<string, unknown>[]>>;
  partial: ReturnType<typeof ref<boolean>>;
  error: ReturnType<typeof ref<string>>;
  run: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
};
const { searches, push } = vi.hoisted(() => ({
  searches: [] as Fake[],
  push: vi.fn(),
}));

vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({ push }),
}));
vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vuex")>()),
  useStore: () => ({ state: { zoConfig: { timestamp_column: "_timestamp" } } }),
}));
vi.mock("@/composables/telemetryAdvisor/useAdvisorLiveSearch", () => ({
  useAdvisorSearch: () => {
    const fake: Fake = {
      state: ref("idle"),
      hits: shallowRef([]),
      partial: ref(false),
      error: ref(""),
      run: vi.fn(),
      cancel: vi.fn(),
    };
    searches.push(fake);
    return fake;
  },
}));

const query = (filter = "a = 1"): CountQuery => ({
  sql: `count ${filter}`,
  filter,
  start_time: 1,
  end_time: 2,
});
const stubs = {
  AlertSampleEvents: {
    props: ["source"],
    template: '<div data-test="table">|{{ source.hits.value.length }}</div>',
  },
  OToggleGroup: {
    props: ["modelValue"],
    emits: ["update:modelValue"],
    template:
      "<div data-test=\"which\" @click=\"$emit('update:modelValue', 'kept')\"><slot /></div>",
  },
  OToggleGroupItem: { template: "<span><slot /></span>" },
  OBanner: { template: '<div><slot /><slot name="actions" /></div>' },
  OButton: { template: "<button><slot /></button>" },
};
const id = (name: string) => `[data-test="telemetry-advisor-rule-rows-${name}"]`;

const mountRows = (props: Record<string, unknown> = {}) =>
  mount(AdvisorRuleRows, {
    props: {
      stream: "app",
      query: query(),
      conditionColumns: ["level"],
      fields: ["message", "level"],
      outdated: false,
      active: true,
      days: 7,
      ...props,
    },
    global: { plugins: [i18n], stubs },
  });
const finish = (fake: Fake, hits: Record<string, unknown>[]) => {
  fake.hits.value = hits;
  fake.state.value = "done";
};
const sqlOf = (fake: Fake) => fake.run.mock.calls.at(-1)![0].sql as string;
const settle = () => new Promise((resolve) => setTimeout(resolve));

describe("AdvisorRuleRows", () => {
  beforeEach(() => {
    searches.length = 0;
    push.mockClear();
  });

  it("loads the dropped list once and the kept list on its first toggle only", async () => {
    const wrapper = mountRows();
    await settle();
    const [dropped, kept] = searches;
    expect(dropped.run).toHaveBeenCalledTimes(1);
    expect(sqlOf(dropped)).toContain("WHERE (a = 1) ORDER BY");
    expect(dropped.run.mock.calls[0][0].rows).toBe(5);
    expect(kept.run).not.toHaveBeenCalled();
    finish(dropped, [{ _timestamp: 1_700_000_000_000_000, level: "info", message: "m" }]);

    await wrapper.get(id("which")).trigger("click");
    await settle();
    expect(kept.run).toHaveBeenCalledTimes(1);
    expect(sqlOf(kept)).toContain("WHERE (a = 1) IS NOT TRUE");
    finish(kept, [{ _timestamp: 1_700_000_000_000_000, level: "warn", message: "k" }]);

    await wrapper.setProps({ active: true });
    expect(dropped.run).toHaveBeenCalledTimes(1);
    expect(kept.run).toHaveBeenCalledTimes(1);
  });

  it("adds the message field only when the condition names none", async () => {
    mountRows();
    await settle();
    expect(sqlOf(searches[0])).toContain('"level", "message"');

    searches.length = 0;
    mountRows({ conditionColumns: ["body"] });
    await settle();
    expect(sqlOf(searches[0])).toContain('"body"');
    expect(sqlOf(searches[0])).not.toContain('"message"');
  });

  it("reloads both lists for a new condition and keeps the old rows while there is none", async () => {
    const wrapper = mountRows();
    await settle();
    finish(searches[0], [{ _timestamp: 1_700_000_000_000_000, level: "info", message: "m" }]);
    await wrapper.setProps({ query: null, outdated: true });
    await settle();
    expect(searches[0].run).toHaveBeenCalledTimes(1);
    expect(wrapper.get(id("table")).text()).toContain("|1");

    await wrapper.setProps({ query: query("a = 2"), outdated: false });
    await settle();
    expect(searches[0].run).toHaveBeenCalledTimes(2);
    expect(sqlOf(searches[0])).toContain("(a = 2)");
  });

  it("claims neither none nor all when the search did not finish", async () => {
    const wrapper = mountRows();
    await settle();
    searches[0].partial.value = true;
    finish(searches[0], []);
    await settle();
    expect(wrapper.get(id("empty")).text()).toContain("Partial result");
  });

  it("says when no rows match, and when the rule drops every row", async () => {
    const wrapper = mountRows();
    await settle();
    expect(wrapper.find(id("loading")).exists()).toBe(true);
    finish(searches[0], []);
    await settle();
    expect(wrapper.get(id("empty")).text()).toBe(
      "No rows match this condition in the last 7 days.",
    );

    await wrapper.get(id("which")).trigger("click");
    await settle();
    finish(searches[1], []);
    await settle();
    expect(wrapper.get(id("empty")).text()).toBe(
      "This condition drops every row of the last 7 days.",
    );
  });

  it("shows an error with Retry that searches again", async () => {
    const wrapper = mountRows();
    await settle();
    searches[0].error.value = "boom";
    searches[0].state.value = "error";
    await settle();
    expect(wrapper.text()).toContain("boom");

    await wrapper.get(id("retry")).trigger("click");
    expect(searches[0].run).toHaveBeenCalledTimes(2);
  });

  it("cancels both lists when the drawer closes", async () => {
    const wrapper = mountRows();
    await settle();
    await wrapper.setProps({ active: false });
    expect(searches[0].cancel).toHaveBeenCalled();
    expect(searches[1].cancel).toHaveBeenCalled();
  });

  it("opens Logs on the chosen list's filter over the same days", async () => {
    const wrapper = mountRows();
    await settle();
    await wrapper.get(id("logs")).trigger("click");
    expect(push.mock.calls[0][0].query.query).toBe(b64EncodeUnicode("a = 1"));
    expect(push.mock.calls[0][0].query.stream).toBe("app");
  });
});
