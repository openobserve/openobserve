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

import { enableAutoUnmount, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";

const { queries, chatError, chatData, zoConfig } = vi.hoisted(() => ({
  queries: [] as Array<() => Record<string, any>>,
  zoConfig: {} as Record<string, unknown>,
  chatError: { value: null as unknown },
  chatData: { value: undefined as unknown },
}));

vi.mock("@tanstack/vue-query", async (importOriginal) => {
  const { ref: vueRef } = await import("vue");
  return {
    ...(await importOriginal<typeof import("@tanstack/vue-query")>()),
    useQuery: (options: () => Record<string, any>) => {
      queries.push(options);
      const first = queries.length === 1;
      return {
        data: vueRef(first ? chatData.value : undefined),
        error: vueRef(first ? chatError.value : null),
        errorUpdatedAt: vueRef(0),
        refetch: vi.fn(async () => ({ data: undefined, error: null })),
      };
    },
  };
});
vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "true", isCloud: "false" } }));
vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: null, userInfo: {}, zoConfig } }),
}));
vi.mock("vue-router", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/services/assistant", () => ({ default: { sessionAlive: async () => false } }));
vi.mock("@/services/assistantAnalytics", () => ({ trackAssistant: vi.fn() }));
vi.mock("@/utils/auth", () => ({ getDecodedUserInfo: () => null }));
vi.mock("./SharedChatState.vue", async () => {
  const { defineComponent: define, h: render } = await import("vue");
  return {
    __esModule: true,
    default: define({
      props: { state: String },
      setup: (props) => () =>
        render("div", { "data-test": "shared-state", "data-state": props.state }),
    }),
  };
});

import SharedChatPage from "./SharedChatPage.vue";

const stub = defineComponent({ setup: () => () => h("div") });

function page(status: number | null, data?: unknown, isPublic = true) {
  queries.length = 0;
  chatError.value = status === null ? null : { response: { status } };
  chatData.value = data;
  return mount(SharedChatPage, {
    props: { token: "tok", isPublic },
    global: {
      stubs: {
        AssistantTranscript: defineComponent({
          setup: () => () => h("div", { "data-test": "transcript" }),
        }),
        AssistantStatusRegion: stub,
        SharedChatHeader: stub,
        SharedChatNotices: stub,
        SharedChatContinue: stub,
      },
    },
  });
}

enableAutoUnmount(afterEach);
afterEach(() => {
  delete zoConfig.ai_chat_sharing_enabled;
});

describe("SharedChatPage", () => {
  it("shows a public link answered with 401 as not available", () => {
    const wrapper = page(401);
    expect(wrapper.find('[data-test="shared-state"]').attributes("data-state")).toBe("not_found");
  });

  it("shows an org link as not available, without reading it, while sharing is off", () => {
    zoConfig.ai_chat_sharing_enabled = false;
    const wrapper = page(null, undefined, false);
    expect(wrapper.find('[data-test="shared-state"]').attributes("data-state")).toBe("not_found");
    expect(queries[0]().enabled).toBe(false);
  });

  it("never retries a public 401", () => {
    page(401);
    const retry = queries[0]().retry as (count: number, error: unknown) => boolean;
    expect(retry(0, { response: { status: 401 } })).toBe(false);
    expect(retry(0, { response: { status: 500 } })).toBe(true);
  });

  it("scrolls once: the loaded page never scrolls around the transcript's own scroller", () => {
    const wrapper = page(null, {
      title: "t",
      mode: "snapshot",
      seq: 1,
      created_at: 1,
      shared_at: 1,
      not_modified: false,
      turns: [],
    });
    const root = wrapper.find('[data-test="assistant-shared-page"]');
    expect(root.classes()).toContain("overflow-hidden");
    expect(root.classes()).not.toContain("overflow-y-auto");
    const transcript = wrapper.find('[data-test="transcript"]').element;
    expect(transcript.parentElement?.parentElement).toBe(root.element);
  });

  it("caps the header and notices so a short window still shows the transcript", () => {
    const wrapper = page(null, {
      title: "t",
      mode: "snapshot",
      seq: 1,
      created_at: 1,
      shared_at: 1,
      not_modified: false,
      turns: [],
    });
    const head = wrapper.find('[data-test="assistant-shared-head"]');
    expect(head.classes()).toEqual(expect.arrayContaining(["max-h-[50vh]", "overflow-y-auto"]));
  });

  it("keeps other failures on the error state", () => {
    const wrapper = page(500);
    expect(wrapper.find('[data-test="shared-state"]').attributes("data-state")).toBe("error");
  });
});
