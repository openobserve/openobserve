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
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import store from "@/test/unit/helpers/store";
import securitySigma from "@/services/securitySigma";
import { okResponse } from "@/views/Security/__fixtures__/securityFixtures";

vi.mock("@/services/securitySigma", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securitySigma")>());
});

import SecurityDetectionCaseGrouping from "./SecurityDetectionCaseGrouping.vue";

let wrapper: VueWrapper | null = null;

const TARGET = {
  alertId: "det-1",
  name: "Scan",
  yaml: "title: Scan",
  stream: "web",
  sourceType: "nginx",
  period: 15,
  frequency: 5,
  silence: 0,
  destinations: ["slack"],
};
const STORED = {
  siem_case_grouping: "detection",
  siem_case_span_minutes: "1440",
  siem_notify_new_entities: "off",
};

const mountTab = async (props: Record<string, unknown> = {}) => {
  wrapper = mount(SecurityDetectionCaseGrouping, {
    props: { orgId: "org", target: TARGET, attributes: STORED, canAuthor: true, ...props },
    global: { provide: { store }, plugins: [store] },
  });
  await flushPromises();
  return wrapper;
};

const spanInput = (w: VueWrapper) =>
  w.find('[data-test="security-detection-case-grouping-span"] input');

const submit = async (w: VueWrapper) => {
  await w.find("form").trigger("submit");
  await flushPromises();
};

beforeEach(() => {
  vi.mocked(securitySigma.updateDetection).mockResolvedValue(okResponse({ id: "det-1" }) as never);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityDetectionCaseGrouping", () => {
  it("saves the edited options and sends the stored rule and schedule back unchanged", async () => {
    const w = await mountTab();
    expect((spanInput(w).element as HTMLInputElement).value).toBe("1");
    await spanInput(w).setValue("3");
    await submit(w);
    await vi.waitFor(() => expect(securitySigma.updateDetection).toHaveBeenCalled());
    expect(securitySigma.updateDetection).toHaveBeenCalledWith("org", "det-1", {
      rule_yaml: "title: Scan",
      stream: "web",
      source_type: "nginx",
      period: 15,
      frequency: 5,
      silence: 0,
      destinations: ["slack"],
      case_options: {
        grouping: "detection",
        reopen: false,
        span_minutes: 3 * 1440,
        notify_new_entities: "off",
      },
    });
    expect(w.emitted("saved")).toHaveLength(1);
  });

  it.each([
    ["31", "days"],
    ["0.5", "days"],
    ["", "days"],
  ])("refuses a span of %j %s", async (typed) => {
    const w = await mountTab();
    await spanInput(w).setValue(typed);
    await submit(w);
    await vi.waitFor(() => expect(w.find('[role="alert"]').exists()).toBe(true));
    expect(securitySigma.updateDetection).not.toHaveBeenCalled();
  });

  it("shows the options as text to someone who may not author, and to a detection with no stored rule", async () => {
    for (const props of [{ canAuthor: false }, { target: null }]) {
      const w = await mountTab(props);
      expect(w.find("form").exists()).toBe(false);
      expect(w.find('[data-test="security-detection-case-grouping-read-only"]').exists()).toBe(
        true,
      );
      w.unmount();
    }
    wrapper = null;
  });
});
