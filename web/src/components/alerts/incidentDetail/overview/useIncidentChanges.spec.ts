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
import { defineComponent, ref } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import type * as CorrelationStream from "@/plugins/correlation/correlationStream";
import { streamTraceRows, StreamSearchError } from "@/plugins/correlation/correlationStream";
import type { IncidentWithAlerts } from "@/services/incidents";
import serviceVersions from "@/services/service_versions";
import streamService from "@/services/stream";
import store from "@/test/unit/helpers/store";
import { firing, FIRST, HOUR, incidentOf, MINUTE } from "./overview.fixtures";
import { hasSource, useIncidentChanges, type IncidentChangesView } from "./useIncidentChanges";

vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "true", isCloud: "false" } }));
vi.mock("@/plugins/correlation/correlationStream", async (importOriginal) => ({
  ...(await importOriginal<typeof CorrelationStream>()),
  streamTraceRows: vi.fn(),
}));

const search = vi.mocked(streamTraceRows);
const refused = (status: number) =>
  Object.assign(new Error("no"), { isAxiosError: true, response: { status } });
const eventRow = { type: "Warning", reason: "BackOff", kind: "Pod", name: "ledger-1", note: "n" };

let wrapper: VueWrapper;
const read = async (over: Partial<IncidentWithAlerts> = {}) => {
  let view!: IncidentChangesView;
  const Host = defineComponent({
    setup() {
      const incident = ref(incidentOf(over));
      view = useIncidentChanges(ref("default"), incident, ref([firing("a", FIRST)]));
      return () => null;
    },
  });
  wrapper = mount(Host, { global: { plugins: [i18n, store] } });
  await flushPromises();
  await flushPromises();
  return view;
};
const streams = (...names: string[]) =>
  vi.spyOn(streamService, "nameList").mockResolvedValue({
    data: { list: names.map((name) => ({ name })) },
  } as never);
const deploys = (list: unknown[]) =>
  vi.spyOn(serviceVersions, "deploys").mockResolvedValue({ data: { deploys: list } } as never);

beforeEach(() => {
  streams("k8s_events", "default");
  deploys([]);
  vi.spyOn(streamService, "schema").mockResolvedValue({
    data: { schema: [{ name: "body_object_kind" }, { name: "body_object_reason" }] },
  } as never);
  search.mockReset().mockResolvedValue([]);
});
afterEach(() => {
  wrapper.unmount();
  vi.restoreAllMocks();
});

describe("useIncidentChanges", () => {
  it("searches the six hours before the first firing and names the first warning", async () => {
    search.mockResolvedValue([{ ...eventRow, first_seen: FIRST - HOUR }]);
    const view = await read();
    expect(search.mock.calls[0][0]).toMatchObject({
      startTime: FIRST - 6 * HOUR,
      endTime: FIRST,
      streamType: "logs",
    });
    expect(view.eventsState).toBe("ready");
    expect(view.earliest?.badge).toBe("BackOff");
  });

  it("merges deploys of the affected service in time order", async () => {
    search.mockResolvedValue([{ ...eventRow, first_seen: FIRST - MINUTE }]);
    deploys([{ version: "2.0", at: FIRST - HOUR, where_key: "k", provisional: false }]);
    const view = await read({ group_values: { service: "ledger", k8s_namespace: "shop" } });
    expect(view.rows.map((row) => row.source)).toEqual(["deploy", "event"]);
    expect(view.deploysState).toBe("ready");
  });

  it("has no source without an events stream or a place to look", async () => {
    streams("default");
    expect((await read()).eventsState).toBe("none");
    wrapper.unmount();
    streams("k8s_events");
    expect((await read({ group_values: { service: "x" } })).eventsState).toBe("unavailable");
    expect(search).not.toHaveBeenCalled();
  });

  it("does not call a refusal an empty answer, and any other failure as one to retry", async () => {
    search.mockRejectedValue(new StreamSearchError({ status: 403 }));
    vi.spyOn(serviceVersions, "deploys").mockRejectedValue(refused(404));
    const view = await read({ group_values: { service: "ledger", k8s_namespace: "shop" } });
    expect([view.eventsState, view.deploysState]).toEqual(["unavailable", "unavailable"]);
    expect([view.eventsState, view.deploysState].some(hasSource)).toBe(false);
    wrapper.unmount();

    search.mockRejectedValue(new StreamSearchError({ status: 500 }));
    const failing = await read({ group_values: { k8s_namespace: "other" } });
    expect(failing.eventsState).toBe("failed");
    search.mockResolvedValue([{ ...eventRow, first_seen: FIRST - HOUR }]);
    failing.retry();
    await flushPromises();
    expect(failing.eventsState).toBe("ready");
    expect(failing.rows).toHaveLength(1);
  });
});
