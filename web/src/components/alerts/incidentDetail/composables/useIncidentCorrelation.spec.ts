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

vi.mock("@/services/incidents", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: {} });
});

import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import incidentsService, {
  type IncidentCorrelatedStreams,
  type IncidentWithAlerts,
} from "@/services/incidents";
import { useIncidentCorrelation, type IncidentCorrelationView } from "./useIncidentCorrelation";

const read = vi.mocked(incidentsService.getCorrelatedStreams);
const MINUTE = 60_000_000;

const incidentOf = (id: string): IncidentWithAlerts => ({
  id,
  org_id: "default",
  key_type: "signature",
  status: "open",
  severity: "P1",
  title: id,
  group_values: {},
  alert_count: 1,
  first_alert_at: 100 * MINUTE,
  last_alert_at: 120 * MINUTE,
  created_at: 0,
  updated_at: 0,
  rca: null,
  alerts: [],
  triggers: [],
});

const answer = (stream?: string): IncidentCorrelatedStreams => ({
  serviceName: "checkout",
  matchedDimensions: {},
  additionalDimensions: {},
  logStreams: [],
  metricStreams: stream ? [{ stream_name: stream, stream_type: "Metrics", filters: {} }] : [],
  traceStreams: [],
  correlationData: null,
});

describe("useIncidentCorrelation", () => {
  const incident = ref<IncidentWithAlerts | null>(null);
  const wanted = ref(false);
  let view: IncidentCorrelationView;
  let wrapper: VueWrapper | null = null;

  beforeEach(() => {
    incident.value = incidentOf("a");
    wanted.value = false;
    read.mockReset().mockResolvedValue(answer("cpu"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    wrapper = mount(
      defineComponent({
        setup() {
          view = useIncidentCorrelation({
            org: ref("default"),
            incident,
            triggers: ref([]),
            alerts: ref([]),
            semanticGroups: ref([]),
            wanted,
          });
          return () => null;
        },
      }),
      { global: { plugins: [i18n, store] } },
    );
  });
  afterEach(() => {
    wrapper?.unmount();
    vi.mocked(console.error).mockRestore();
  });

  it("reads nothing until a telemetry tab opens, then once", async () => {
    await flushPromises();
    expect(read).not.toHaveBeenCalled();

    wanted.value = true;
    await flushPromises();
    wanted.value = false;
    await flushPromises();
    wanted.value = true;
    await flushPromises();

    expect(read).toHaveBeenCalledTimes(1);
    expect(view.state).toBe("ready");
  });

  it("widens the incident's window by 15 minutes on each side", () => {
    expect(view.timeRange).toEqual({ startTime: 85 * MINUTE, endTime: 135 * MINUTE });
  });

  it("drops the streams of an incident the user already left", async () => {
    let release!: (value: IncidentCorrelatedStreams) => void;
    read.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    wanted.value = true;
    await flushPromises();
    expect(view.state).toBe("loading");

    wanted.value = false;
    incident.value = incidentOf("b");
    await flushPromises();
    release(answer("cpu-of-a"));
    await flushPromises();
    expect(view.data).toBeNull();

    wanted.value = true;
    await flushPromises();
    expect(view.data?.metricStreams[0].stream_name).toBe("cpu");
  });

  it("tells a failed read from an empty one, and retries", async () => {
    read.mockRejectedValueOnce(new Error("offline"));
    wanted.value = true;
    await flushPromises();
    expect(view.state).toBe("error");
    expect(view.error).toBe("offline");

    read.mockResolvedValueOnce(answer());
    await view.refresh();
    expect(view.state).toBe("empty");
    expect(view.error).toBeNull();
  });
});
