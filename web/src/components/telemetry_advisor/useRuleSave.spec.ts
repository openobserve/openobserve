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

import { ref } from "vue";
import { mount } from "@vue/test-utils";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { describe, expect, it, vi } from "vitest";
import i18n from "@/locales";
import { useRuleSave, type RuleWrite } from "./useRuleSave";

const { toast, applyRule } = vi.hoisted(() => ({ toast: vi.fn(), applyRule: vi.fn() }));

vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("@/services/telemetry_advisor.queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/telemetry_advisor.queries")>()),
  applyRuleMutation: () => ({ mutationFn: applyRule }),
}));

describe("useRuleSave", () => {
  it.each([
    ["aggregation", true],
    ["stream", false],
  ])("after a Fleet draft of kind %s, mentions the gateway: %s", async (kind, mentioned) => {
    applyRule.mockResolvedValue({});
    const wrapper = mount(
      { template: "<div />", setup: () => useRuleSave() },
      { global: { plugins: [i18n, [VueQueryPlugin, { queryClient: new QueryClient() }]] } },
    );
    const saved = await wrapper.vm.save({
      id: "r1",
      target: { kind, stream_type: "metrics", stream_name: "requests_total" },
      path: "fleet",
      fleet: { choice: { config_id: "c", pipeline: "metrics" }, token: { latest_version: 1 } },
    } as unknown as RuleWrite);
    expect(saved).toBe(true);
    const { message } = toast.mock.lastCall![0];
    expect(message).toContain("Publish and roll it out in Fleet");
    expect(message.includes("point your agents at the gateway")).toBe(mentioned);
    wrapper.unmount();
  });
});
