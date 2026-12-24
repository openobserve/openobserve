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
import { fillField } from "@/test/unit/helpers/fillField";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { h } from "vue";
import { RouterView, createMemoryHistory, createRouter } from "vue-router";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import sloService from "@/services/slos";
import AddSlo from "./AddSlo.vue";

vi.mock("@/services/slos", () => ({
  default: {
    get: vi.fn(),
    update: vi.fn(() => Promise.resolve({ data: {} })),
    eligibleAlerts: vi.fn(() => Promise.resolve({ data: { list: [] } })),
    alertPreview: vi.fn(() => Promise.resolve({ data: null })),
  },
}));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: () => Promise.resolve({ list: [] }),
    getStream: vi.fn(() => Promise.resolve({ schema: [] })),
  }),
}));

const Stub = { render: () => h("div") };
let wrapper: VueWrapper | null = null;

async function open(path: string) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/slos", name: "sloList", component: Stub },
      { path: "/slos/add", name: "addSlo", component: AddSlo },
      { path: "/slos/edit/:slo_id", name: "editSlo", component: AddSlo },
    ],
  });
  await router.push(path);
  wrapper = mount(
    { render: () => h(RouterView) },
    {
      attachTo: document.body,
      global: {
        plugins: [router, store, i18n],
        stubs: {
          SloExpressionField: Stub,
          SloPreviewChart: Stub,
          SloTimeSlicePreview: Stub,
          SloAlertPreview: Stub,
        },
      },
    },
  );
  await flushPromises();
  return router;
}
const sliType = () => (wrapper!.findComponent(AddSlo).vm as any).form.sli_type;

describe("AddSlo type from the URL", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(sloService.get).mockResolvedValue({
      data: {
        id: "s1",
        org: store.state.selectedOrganization.identifier,
        folder_id: "default",
        name: "checkout",
        description: "",
        sli_type: "count",
        config: {
          source: {
            mode: "single_query",
            query: { stream: "logs_stream", stream_type: "logs", good_expr: "status < 500" },
          },
        },
        window_secs: 604800,
        slice_interval_secs: 300,
        target: 99,
        tags: [],
        enabled: true,
      },
    } as never);
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it("starts on the type named by ?sli_type= and on Count for an unknown one", async () => {
    await open("/slos/add?sli_type=time_slice");
    expect(sliType()).toBe("time_slice");
    wrapper!.unmount();
    await open("/slos/add?sli_type=bogus");
    expect(sliType()).toBe("count");
  });

  it("switches type when the URL changes while the form is open", async () => {
    const router = await open("/slos/add?sli_type=time_slice");
    await router.push("/slos/add?sli_type=alert");
    await flushPromises();
    expect(sliType()).toBe("alert");
    await router.push("/slos/add?sli_type=bogus");
    await flushPromises();
    expect(sliType()).toBe("alert");
  });

  it("re-applies a repeat pick whose URL already names the type, then drops the nonce", async () => {
    const router = await open("/slos/add?sli_type=time_slice");
    (wrapper!.findComponent(AddSlo).vm as any).form.sli_type = "count";
    await router.push("/slos/add?sli_type=time_slice&palette_intent=a");
    await flushPromises();
    expect(sliType()).toBe("time_slice");
    expect(router.currentRoute.value.query).toEqual({ sli_type: "time_slice" });
  });

  describe("a Command K pick while the form is open", () => {
    const form = () => (wrapper!.findComponent(AddSlo).vm as any).form;

    it("switches the type of a form nothing was typed into, and of one the last pick left", async () => {
      const router = await open("/slos/add");
      document.dispatchEvent(new Event("keydown", { bubbles: true }));
      await router.push("/slos/add?sli_type=time_slice&palette_intent=a");
      await flushPromises();
      expect(sliType()).toBe("time_slice");
      await router.push("/slos/add?sli_type=alert&palette_intent=b");
      await flushPromises();
      expect(sliType()).toBe("alert");
    });

    it("keeps the type and the query of a form the user has filled in", async () => {
      const router = await open("/slos/add");
      await fillField("slos-addslo-name", "checkout latency");
      form().config.good_expr = "status < 500";
      await router.push("/slos/add?sli_type=time_slice&palette_intent=a");
      await flushPromises();
      expect(sliType()).toBe("count");
      expect(form().name).toBe("checkout latency");
      expect(form().config.good_expr).toBe("status < 500");
    });

    it("stops following picks once the user typed after a pick", async () => {
      const router = await open("/slos/add");
      await router.push("/slos/add?sli_type=time_slice&palette_intent=a");
      await flushPromises();
      await fillField("slos-addslo-name", "mine");
      await router.push("/slos/add?sli_type=alert&palette_intent=b");
      await flushPromises();
      expect(sliType()).toBe("time_slice");
      expect(form().name).toBe("mine");
    });

    it("drops the nonce of a pick it ignored", async () => {
      const router = await open("/slos/add");
      await fillField("slos-addslo-name", "mine");
      await router.push("/slos/add?sli_type=alert&palette_intent=a");
      await flushPromises();
      expect(router.currentRoute.value.query.palette_intent).toBeUndefined();
    });
  });

  it("keeps the saved SLO's own type when editing", async () => {
    await open("/slos/edit/s1?sli_type=alert");
    expect(sliType()).toBe("count");
  });
});
