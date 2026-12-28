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
import { defineComponent } from "vue";
import { createStore } from "vuex";
import alertCalibration from "@/services/alert_calibration";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import { useNoisyAlerts } from "./useNoisyAlerts";

vi.mock("@/services/alert_calibration", async (original) => ({
  ...(await original<typeof import("@/services/alert_calibration")>()),
  default: { readDigests: vi.fn(), listDismissals: vi.fn() },
}));

vi.mock("@/aws-exports", async (original) => {
  const actual = await original<typeof import("@/aws-exports")>();
  return { default: { ...actual.default, isEnterprise: "true" } };
});

const RUN = { window_start: 1, window_end: 2, emitted_at: 200 };
const NOISE = {
  _timestamp: 200,
  kind: "finding",
  rule_id: "noise",
  severity: "warning",
  schema_version: 2,
  alert_id: "a",
  alert_name: "Disk",
  pattern: "short_blips",
};

const read = async (enabled = true) => {
  let noisy!: ReturnType<typeof useNoisyAlerts>;
  mount(
    defineComponent({
      setup() {
        noisy = useNoisyAlerts("acme");
        return () => null;
      },
    }),
    {
      global: {
        plugins: [
          createStore({ state: { zoConfig: { alert_calibration_enabled: enabled } } }),
          withQueryClient(),
        ],
      },
    },
  );
  await flushPromises();
  await flushPromises();
  return noisy;
};

const respond = (runs: unknown[], records: unknown[]) =>
  vi
    .mocked(alertCalibration.readDigests)
    .mockImplementation(async (_org, path) => (path ? records : runs) as never);

describe("useNoisyAlerts", () => {
  beforeEach(() => {
    vi.mocked(alertCalibration.readDigests).mockReset();
    vi.mocked(alertCalibration.listDismissals)
      .mockReset()
      .mockResolvedValue({ data: { items: [], total: 0, next_cursor: null } } as never);
  });

  it("reads the noise of the latest run only", async () => {
    respond([RUN], [NOISE]);
    const noisy = await read();

    expect([...noisy.byAlertId.value.keys()]).toEqual(["a"]);
    expect(noisy.loading.value).toBe(false);
    expect(vi.mocked(alertCalibration.readDigests).mock.calls[1]).toMatchObject([
      "acme",
      "/records",
      { window_start: 1, window_end: 2, kind: "finding", rule_id: "noise" },
      expect.anything(),
      { silentForbidden: true },
    ]);
  });

  it("asks for nothing while calibration is off, not even on retry", async () => {
    const noisy = await read(false);
    await noisy.retry();

    expect(noisy.enabled.value).toBe(false);
    expect(alertCalibration.readDigests).not.toHaveBeenCalled();
    expect(alertCalibration.listDismissals).not.toHaveBeenCalled();
  });

  it.each([
    ["a run without noise", [RUN], true],
    ["no run at all", [], false],
  ])("tells %s from the other", async (_name, runs, hasRun) => {
    respond(runs, []);
    const noisy = await read();

    expect(noisy.hasRun.value).toBe(hasRun);
    expect(noisy.loading.value).toBe(false);
    expect(noisy.byAlertId.value.size).toBe(0);
  });

  it.each([
    [404, { enabled: false, refused: false, failed: false }],
    [403, { enabled: true, refused: true, failed: false }],
    [500, { enabled: true, refused: false, failed: true }],
  ])("reads a %i as its own state", async (status, expected) => {
    vi.mocked(alertCalibration.readDigests).mockRejectedValue({ response: { status } });
    const noisy = await read();

    expect({
      enabled: noisy.enabled.value,
      refused: noisy.refused.value,
      failed: noisy.failed.value,
    }).toEqual(expected);
    expect(noisy.byAlertId.value.size).toBe(0);
  });

  it("fails when the dismissals cannot be read, as a dismissed alert would come back", async () => {
    respond([RUN], [NOISE]);
    vi.mocked(alertCalibration.listDismissals).mockRejectedValue({ response: { status: 500 } });
    const noisy = await read();

    expect(noisy.failed.value).toBe(true);
    expect(noisy.byAlertId.value.size).toBe(0);
  });
});
