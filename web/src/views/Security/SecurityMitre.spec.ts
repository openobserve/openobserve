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
import type { Router } from "vue-router";
import store from "@/test/unit/helpers/store";
import alertsService from "@/services/alerts";
import { invalidateSiemDetections } from "@/composables/security/useSiemDetections";
import {
  alertListResponse,
  authorOnly,
  grantAll,
  historySummaryResponse,
  makeSecurityRouter,
  triageOnly,
} from "./__fixtures__/securityFixtures";

vi.mock("@/services/securitySigma", async () =>
  (await import("@/views/Security/__fixtures__/sigmaFixtures")).mockSigmaService(),
);
vi.mock("@/services/alerts", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/alerts")>());
});
vi.mock("@/composables/security/useSecurityAccess", async (importOriginal) => {
  const f = await import("./__fixtures__/securityFixtures");
  return {
    ...(await importOriginal<typeof import("@/composables/security/useSecurityAccess")>()),
    useSecurityAccess: f.mockSecurityAccess,
    loadSecurityAccess: async () => ({ read: true, ...f.accessGrants }),
    isSecurityGated: () => false,
  };
});
vi.mock("@/lib/overlay/Drawer/ODrawer.vue", async () => {
  const f = await import("./__fixtures__/securityFixtures");
  return f.drawerStubModule;
});

import SecurityMitre from "./SecurityMitre.vue";

let wrapper: VueWrapper | null = null;
let router: Router;

const mountView = async () => {
  router = await makeSecurityRouter("/security/mitre");
  wrapper = mount(SecurityMitre, { global: { provide: { store }, plugins: [store, router] } });
  await flushPromises();
  return wrapper;
};

beforeEach(() => {
  grantAll();
  invalidateSiemDetections();
  vi.mocked(alertsService.listByFolderId).mockResolvedValue(alertListResponse() as never);
  vi.mocked(alertsService.getHistorySummary).mockResolvedValue(historySummaryResponse() as never);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityMitre", () => {
  it("colours techniques covered by the seed detections and counts the firings", async () => {
    const w = await mountView();
    const stopLogging = w.find('[data-test="security-mitre-cell-T1562.008"]');
    expect(stopLogging.exists()).toBe(true);
    expect(stopLogging.text()).toContain("3");
    expect(w.find('[data-test="security-mitre-cell-T1098.001"]').exists()).toBe(true);
    expect(w.find('[data-test="security-mitre-stat-firing"]').text()).toContain("1");
    expect(alertsService.getHistorySummary).toHaveBeenCalledWith(
      "default",
      expect.objectContaining({ alert_ids: "alert-stop-logging,alert-access-key" }),
    );
  });

  it("opens a technique and shows the installed detection in the drawer", async () => {
    const w = await mountView();
    await w.find('[data-test="security-mitre-cell-T1562.008"]').trigger("click");
    await flushPromises();
    const drawer = w.find('[data-test="security-mitre-drawer"]');
    expect(drawer.exists()).toBe(true);
    expect(drawer.text()).toContain("T1562.008");
    expect(
      w
        .find(
          '[data-test="security-mitre-detection-AWS_CloudTrail_Logging_Disabled__aws_cloudtrail"]',
        )
        .exists(),
    ).toBe(true);
  });

  it("routes Enable on an uninstalled catalog rule to Detections with its sigma id", async () => {
    const w = await mountView();
    await w.find('[data-test="security-mitre-cell-T1078.004"]').trigger("click");
    await flushPromises();
    const push = vi.spyOn(router, "push");
    await w
      .find('[data-test="security-mitre-enable-2b1a2a3d-6b41-4e58-91f0-31b7e4b8b7a1"]')
      .trigger("click");
    expect(push).toHaveBeenCalledWith({
      path: "/security/detections",
      query: { org_identifier: "default", sigma_id: "2b1a2a3d-6b41-4e58-91f0-31b7e4b8b7a1" },
    });
  });

  it("hides covered techniques under the Gaps view", async () => {
    const w = await mountView();
    await w.find('[data-test="security-mitre-view-gaps"]').trigger("click");
    await flushPromises();
    expect(w.find('[data-test="security-mitre-cell-T1562.008"]').exists()).toBe(false);
    expect(w.find('[data-test="security-mitre-cell-T1078.004"]').exists()).toBe(true);
  });
});

describe("SecurityMitre refused reads", () => {
  const LOCK = '[data-test="security-mitre-access-lock"]';
  const forbidden = () =>
    Object.assign(new Error("Request failed with status code 403"), {
      response: { status: 403, data: {} },
    });

  it("locks the firing data when the alert list is refused, keeping the coverage matrix", async () => {
    vi.mocked(alertsService.listByFolderId).mockRejectedValue(forbidden());
    const w = await mountView();
    expect(w.find(LOCK).exists()).toBe(true);
    expect(w.find('[data-test="security-mitre-stat-firing"]').text()).toContain("—");
    expect(w.find('[data-test="security-mitre-cell-T1078.004"]').exists()).toBe(true);
    expect(w.text()).not.toContain("Request failed with status code 403");
  });

  it("locks the firing data when the alert history is refused", async () => {
    vi.mocked(alertsService.getHistorySummary).mockRejectedValue(forbidden());
    const w = await mountView();
    expect(w.find(LOCK).exists()).toBe(true);
    expect(w.find('[data-test="security-mitre-stat-firing"]').text()).toContain("—");
    expect(w.text()).not.toContain("Request failed with status code 403");
  });

  const openFirings = async (w: VueWrapper) => {
    await w.find('[data-test="security-mitre-cell-T1078.004"]').trigger("click");
    await flushPromises();
    await w.find('[data-test="security-mitre-drawer-tab-firings"]').trigger("mousedown", {
      button: 0,
    });
    await flushPromises();
  };

  it.each([
    ["alert list", () => vi.mocked(alertsService.listByFolderId)],
    ["alert history", () => vi.mocked(alertsService.getHistorySummary)],
  ])("locks the technique drawer, not a zero, when the %s is refused", async (_name, target) => {
    target().mockRejectedValue(forbidden());
    const w = await mountView();
    await openFirings(w);
    const drawer = w.find('[data-test="security-mitre-drawer"]');
    expect(w.find('[data-test="security-mitre-firings-access-lock"]').exists()).toBe(true);
    expect(drawer.text()).not.toContain("Nothing fired for this technique");
    expect(drawer.text()).toMatch(/Firings \(7d\)\s*—/);
  });

  it("does not offer a Firing filter while the firing data is locked", async () => {
    vi.mocked(alertsService.listByFolderId).mockRejectedValue(forbidden());
    const w = await mountView();
    await w.find('[data-test="security-mitre-stat-firing"]').trigger("click");
    await w.find('[data-test="security-mitre-view-firing"]').trigger("click");
    await flushPromises();
    expect(w.find('[data-test="security-mitre-view-firing"]').attributes("disabled")).toBeDefined();
    expect(w.find('[data-test="security-mitre-empty"]').exists()).toBe(false);
    expect(w.find('[data-test="security-mitre-cell-T1078.004"]').exists()).toBe(true);
  });

  it("holds the lock while a refresh is pending instead of showing a zero", async () => {
    vi.mocked(alertsService.listByFolderId).mockRejectedValue(forbidden());
    const w = await mountView();
    vi.mocked(alertsService.listByFolderId).mockReturnValue(new Promise(() => {}) as never);
    await w.find('[data-test="security-mitre-refresh"]').trigger("click");
    await flushPromises();
    expect(w.find(LOCK).exists()).toBe(true);
    expect(w.find('[data-test="security-mitre-stat-firing"]').text()).toContain("—");
  });

  it("holds the lock while only the history read is still pending after the list recovers", async () => {
    vi.mocked(alertsService.listByFolderId).mockRejectedValueOnce(forbidden());
    const w = await mountView();
    vi.mocked(alertsService.getHistorySummary).mockReturnValue(new Promise(() => {}) as never);
    await w.find('[data-test="security-mitre-refresh"]').trigger("click");
    await flushPromises();
    expect(w.find(LOCK).exists()).toBe(true);
    expect(w.find('[data-test="security-mitre-stat-firing"]').text()).toContain("—");
  });

  it("keeps the matrix when a refusal arrives while the Firing view is active", async () => {
    const w = await mountView();
    expect(w.find('[data-test="security-mitre-cell-T1562.008"]').text()).toContain("3");
    await w.find('[data-test="security-mitre-view-firing"]').trigger("click");
    vi.mocked(alertsService.listByFolderId).mockRejectedValue(forbidden());
    await w.find('[data-test="security-mitre-refresh"]').trigger("click");
    await flushPromises();
    expect(w.find(LOCK).exists()).toBe(true);
    expect(w.find('[data-test="security-mitre-empty"]').exists()).toBe(false);
    expect(w.find('[data-test="security-mitre-cell-T1078.004"]').exists()).toBe(true);
    expect(w.find('[data-test="security-mitre-cell-T1562.008"]').text()).not.toContain("3");
  });

  it("drops the lock once a refresh succeeds", async () => {
    vi.mocked(alertsService.listByFolderId).mockRejectedValueOnce(forbidden());
    const w = await mountView();
    expect(w.find(LOCK).exists()).toBe(true);
    await w.find('[data-test="security-mitre-refresh"]').trigger("click");
    await flushPromises();
    expect(w.find(LOCK).exists()).toBe(false);
    expect(w.find('[data-test="security-mitre-stat-firing"]').text()).not.toContain("—");
  });

  it("shows no lock and a real firing count when both reads succeed", async () => {
    const w = await mountView();
    expect(w.find(LOCK).exists()).toBe(false);
    expect(w.find('[data-test="security-mitre-stat-firing"]').text()).toContain("1");
    expect(w.find('[data-test="security-mitre-stat-firing"]').text()).not.toContain("—");
  });
});

describe("SecurityMitre authoring access", () => {
  const ENABLE = '[data-test="security-mitre-enable-2b1a2a3d-6b41-4e58-91f0-31b7e4b8b7a1"]';
  const openGap = async () => {
    const w = await mountView();
    await w.find('[data-test="security-mitre-cell-T1078.004"]').trigger("click");
    await flushPromises();
    return w;
  };

  it("shows a triage-only analyst the gap without an Enable control", async () => {
    triageOnly();
    const w = await openGap();
    expect(w.find('[data-test="security-mitre-drawer"]').exists()).toBe(true);
    expect(w.find(ENABLE).exists()).toBe(false);
  });

  it("offers Enable to an author", async () => {
    authorOnly();
    const w = await openGap();
    expect(w.find(ENABLE).exists()).toBe(true);
  });
});
