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

import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import AlertHistory from "@/components/alerts/AlertHistory.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { OTableRowsStub } from "@/test/unit/helpers/dropdownStubs";
import { queryClient } from "@/composables/query/queryClient";

vi.mock("@/services/alerts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { listByFolderId: vi.fn(), getHistory: vi.fn() },
  });
});
vi.mock("@/utils/date", () => ({
  formatDate: vi.fn(() => "2024-01-01 00:00:00"),
  formatToReadable: vi.fn(() => "1 day ago"),
  formatTimestamp: vi.fn(() => "1 min ago"),
  formatToTimeCompact: vi.fn(() => "Jan 1, 2024"),
}));

import alertsService from "@/services/alerts";

const run = {
  alert_name: "checkout_api_down",
  alert_id: "a1",
  timestamp: 1_786_500_000_000_000,
  start_time: 1_786_499_997_000_000,
  end_time: 1_786_500_000_000_000,
  is_realtime: false,
  is_silenced: false,
  retries: 0,
};

const suppressedBy = JSON.stringify({
  summary: "upstream_down is firing",
  conditions: [
    {
      fn: "alert_firing",
      args: { alert_id: "u1" },
      negate: false,
      label: "upstream_down",
      result: true,
    },
  ],
  query: { ran: false, rows: null },
  combine: "or",
  match: "any",
  verdict: true,
});

const hits = [
  { ...run, status: "suppressed", suppressed_by: suppressedBy },
  {
    ...run,
    timestamp: 1_786_499_000_000_000,
    status: "firing",
    error: "suppression: ReferenceNotFound: alert 2rXmB7cLp4 not found",
    suppressed_by: JSON.stringify({
      conditions: [
        { fn: "alert_firing", args: { alert_id: "2rXmB7cLp4" }, negate: false, result: null },
      ],
      query: { ran: true, rows: "0" },
      combine: "or",
      match: "any",
      verdict: false,
      error: { code: "ReferenceNotFound", message: "Alert not found", condition_index: 0 },
    }),
  },
  { ...run, timestamp: 1_786_498_000_000_000, status: "suppressed", suppressed_by: "{broken" },
];

let wrapper: VueWrapper<any>;

const mountHistory = async () => {
  wrapper = mount(AlertHistory, {
    global: {
      plugins: [i18n, store, router],
      stubs: {
        ODialog: {
          template: '<div v-if="open" data-test="dialog-stub"><slot /></div>',
          props: ["open"],
        },
        DateTime: { template: "<div />" },
        OTable: OTableRowsStub,
        OSelect: { template: "<div />" },
        NoData: { template: "<div />" },
      },
    },
  });
  await flushPromises();
};

const rowsOf = () => wrapper.findAll('[data-test="otable-stub-row"]');
const cell = (row: number, col: string) => rowsOf()[row].find(`[data-col="${col}"]`);

describe("AlertHistory suppression-rule runs", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.mocked(alertsService.listByFolderId).mockResolvedValue({ data: { list: [] } } as any);
    vi.mocked(alertsService.getHistory).mockResolvedValue({
      data: { hits, total: hits.length },
    } as any);
  });
  afterEach(() => wrapper?.unmount());

  it("a rule-suppressed run reads Suppressed, with the reason in the Suppression column", async () => {
    await mountHistory();
    expect(cell(0, "status").text()).toContain("Suppressed");
    expect(cell(0, "suppression").text()).toBe("upstream_down is firing");
  });

  it("a run whose check failed keeps its firing status and its error icon", async () => {
    await mountHistory();
    expect(cell(1, "status").text()).toContain("Firing");
    expect(cell(1, "suppression").text()).toBe("—");
    expect(
      cell(1, "actions").find('[data-test="pipeline-list-undefined-error-indicator"]').exists(),
    ).toBe(true);
  });

  it("an unreadable record falls back to no reason", async () => {
    await mountHistory();
    expect(cell(2, "suppression").text()).toBe("—");
  });

  it("the run details show each part and the verdict", async () => {
    await mountHistory();
    await cell(0, "actions").find('[data-test="alert-history-view-details"]').trigger("click");
    await flushPromises();
    const block = wrapper.find('[data-test="alert-history-suppression-block"]');
    expect(block.find('[data-test="alert-history-suppression-headline"]').text()).toBe(
      "Not sent: upstream_down is firing.",
    );
    expect(block.text()).toContain("upstream_down is firing");
    expect(block.text()).toContain("Match any");
  });
});
