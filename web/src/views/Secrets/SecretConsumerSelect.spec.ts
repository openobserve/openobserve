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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import OForm from "@/lib/forms/Form/OForm.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import SecretConsumerSelect from "./SecretConsumerSelect.vue";
import destination from "@/services/alert_destination";
import aiToolsets from "@/services/ai_toolsets";
import { queryClient } from "@/composables/query/queryClient";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";

vi.mock("@/services/alert_destination", () => ({ default: { list: vi.fn() } }));
vi.mock("@/services/ai_toolsets", () => ({ default: { list: vi.fn() } }));

const mountSelect = async (type: string, selected: string[]) => {
  const w = mount(OForm, {
    props: { defaultValues: { ids: selected } },
    slots: {
      default: `<SecretConsumerSelect name="ids" type="${type}" :selected='${JSON.stringify(selected)}' />`,
    },
    global: { plugins: [i18n, store], provide: { store }, components: { SecretConsumerSelect } },
  });
  await flushPromises();
  return w;
};

describe("SecretConsumerSelect", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.clearAllMocks();
  });

  it("offers existing destinations by name and keeps an id whose consumer is gone", async () => {
    vi.mocked(destination.list).mockResolvedValue({
      data: [{ id: "d1", name: "pagerduty" }, { name: "older-server-row" }],
    } as Awaited<ReturnType<typeof destination.list>>);
    const w = await mountSelect("alert_destination", ["d1", "d9"]);
    expect(vi.mocked(destination.list).mock.calls[0][0]).toMatchObject({ module: "alert" });
    expect(w.findComponent(OSelect).props("options")).toEqual([
      { label: "pagerduty", value: "d1" },
      { label: "Deleted consumer (d9)", value: "d9" },
    ]);
    w.unmount();
  });

  it("reads toolsets from the toolset list", async () => {
    vi.mocked(aiToolsets.list).mockResolvedValue({
      data: { toolsets: [{ id: "t1", name: "Runbooks" }] },
    } as Awaited<ReturnType<typeof aiToolsets.list>>);
    const w = await mountSelect("ai_toolset", []);
    expect(w.findComponent(OSelect).props("options")).toEqual([{ label: "Runbooks", value: "t1" }]);
    w.unmount();
  });
});
