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
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computed, reactive, ref } from "vue";

import type { HistoryRow } from "@/composables/assistant";
import i18n from "@/locales";
import { raw } from "@/types/i18n";

import { historyRow } from "../__tests__/fakeAssistant";
import AssistantNewChatBelow from "./AssistantNewChatBelow.vue";

const fake = vi.hoisted(() => ({
  rows: null as unknown as { value: HistoryRow[] },
  status: null as unknown as { value: string },
  ensureLoaded: vi.fn(),
}));

vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant")>()),
  useAssistantHistory: () => ({
    recent: (n: number) => computed(() => fake.rows.value.slice(0, n)),
    listState: computed(() => ({ status: fake.status.value })),
    ensureLoaded: fake.ensureLoaded,
  }),
}));

const row = (n: number) => historyRow({ sid: `sid-${n}`, title: raw(`Chat ${n}`) });

const mountBelow = () => mount(AssistantNewChatBelow, { global: { plugins: [i18n] } });

describe("AssistantNewChatBelow", () => {
  beforeEach(() => {
    fake.rows = ref<HistoryRow[]>([]);
    fake.status = ref("ready");
    fake.ensureLoaded.mockReset();
  });

  it("lists no recent chats for a returning user", async () => {
    fake.rows.value = [row(1), row(2), row(3)];
    const wrapper = mountBelow();
    await flushPromises();
    expect(fake.ensureLoaded).toHaveBeenCalledTimes(1);
    expect(wrapper.find("button").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Chat 1");
  });

  it("offers a first-time user one quiet chip that asks what the agent can do", async () => {
    const wrapper = mountBelow();
    await flushPromises();
    const chip = wrapper.get('[data-test="assistant-first-chat-ask"]');
    expect(wrapper.findAll("button")).toHaveLength(1);
    expect(chip.text()).toBe("What can you do?");
    await chip.trigger("click");
    expect(wrapper.emitted("ask")).toEqual([["What can you do?"]]);
  });

  it("offers nothing while the list loads or after a failed read, never claiming there are no chats", async () => {
    for (const status of ["idle", "loading", "error"]) {
      fake.status = reactive({ value: status });
      const wrapper = mountBelow();
      await flushPromises();
      expect(wrapper.find("button").exists()).toBe(false);
      wrapper.unmount();
    }
  });
});
