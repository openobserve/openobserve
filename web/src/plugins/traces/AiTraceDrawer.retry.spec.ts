// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import i18n from "@/locales";

const code = vi.hoisted(() => ({ reads: 0 }));
// The drawer asks for the trace view's code on every try; the first try fails, as after a lost connection.
vi.mock("vue", async (importOriginal) => {
  const vue = await importOriginal<typeof import("vue")>();
  return {
    ...vue,
    defineAsyncComponent: (options: object) =>
      vue.defineAsyncComponent({
        ...options,
        loader: () =>
          ++code.reads === 1
            ? Promise.reject(new Error("offline"))
            : Promise.resolve(vue.defineComponent({ template: '<p data-test="trace">trace</p>' })),
      }),
  };
});

import AiTraceDrawer from "./AiTraceDrawer.vue";

it("offers Retry when the code of the trace view does not load, and Retry loads it", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const wrapper = mount(AiTraceDrawer, {
    props: { open: true, trace: { traceId: "t", stream: "s", startTime: 1, endTime: 2 } },
    global: {
      plugins: [i18n],
      config: { errorHandler: () => {} },
      stubs: { ODrawer: { template: "<div><slot /></div>" }, OTooltip: true },
    },
  });
  await flushPromises();
  const failed = wrapper.find('[data-test="ai-trace-drawer-error"]');
  expect(failed.exists()).toBe(true);
  await failed.find("button").trigger("click");
  await flushPromises();
  expect(code.reads).toBe(2);
  expect(wrapper.find('[data-test="trace"]').exists()).toBe(true);
});
