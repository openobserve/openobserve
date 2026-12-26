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
import securitySigma from "@/services/securitySigma";
import { invalidateSiemDetections } from "@/composables/security/useSiemDetections";
import {
  alertListResponse,
  authorOnly,
  grantAll,
  historySummaryResponse,
  makeSecurityRouter,
  okResponse,
  RULE_STOP_LOGGING,
  siemAlert,
  triageOnly,
} from "./__fixtures__/securityFixtures";
import { coverageFixture } from "./__fixtures__/sigmaFixtures";

vi.mock("@/services/securitySigma", async () =>
  (await import("@/views/Security/__fixtures__/sigmaFixtures")).mockSigmaService(),
);
vi.mock("@/services/alerts", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/alerts")>());
});
vi.mock("@/composables/security/useSecurityAccess", async () => {
  const f = await import("./__fixtures__/securityFixtures");
  return {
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

  it("counts a revoked id and its successor firing as one technique", async () => {
    const successor = {
      ...RULE_STOP_LOGGING,
      id: "5e1c7a90-3b2d-4f6e-9a18-0c4d2b7e6f31",
      title: "Cloud Log Disabled",
      techniques: "T1685.002",
      tactics: "defense_impairment",
    };
    const list = alertListResponse().data.list;
    vi.mocked(alertsService.listByFolderId).mockResolvedValue(
      okResponse({ list: [...list, siemAlert(successor, "alert-successor")] }) as never,
    );
    const history = historySummaryResponse();
    history.data.rows.push({ ...history.data.rows[0], alert_id: "alert-successor" });
    vi.mocked(alertsService.getHistorySummary).mockResolvedValue(history as never);
    const extra = {
      ...coverageFixture.matrix.cells.find((c) => c.id === "T1562.008")!,
      id: "T1685.002",
      catalogRules: [],
      detections: [],
    };
    const coverage = vi.spyOn(securitySigma, "coverage").mockResolvedValue(
      okResponse({
        ...coverageFixture,
        matrix: {
          ...coverageFixture.matrix,
          columns: coverageFixture.matrix.columns.map((c) =>
            c.tactic === "defense_impairment" ? { ...c, cells: [...c.cells, extra.id] } : c,
          ),
          cells: [...coverageFixture.matrix.cells, extra],
        },
      }) as never,
    );
    const w = await mountView();
    expect(w.find('[data-test="security-mitre-cell-T1685.002"]').exists()).toBe(true);
    expect(w.find('[data-test="security-mitre-cell-T1685.002"]').text()).toContain("3");
    expect(w.find('[data-test="security-mitre-stat-firing"]').text()).toContain("1");
    expect(w.find('[data-test="security-mitre-stat-firing"]').text()).not.toContain("2");
    coverage.mockRestore();
  });

  it("opens a technique's 169 catalog rules on the first 50, with Show all for the rest", async () => {
    const { rootRule, sigmaCatalogFixture } = await import("./__fixtures__/sigmaFixtures");
    const rules = Array.from({ length: 169 }, (_, i) => ({
      ...rootRule,
      key: `bulk-${i}`,
      id: `bulk-${i}`,
      title: `Bulk rule ${i}`,
    }));
    vi.spyOn(securitySigma, "catalog").mockResolvedValue(
      okResponse({ ...sigmaCatalogFixture, rules }) as never,
    );
    vi.spyOn(securitySigma, "coverage").mockResolvedValue(
      okResponse({
        ...coverageFixture,
        matrix: {
          ...coverageFixture.matrix,
          cells: coverageFixture.matrix.cells.map((c) =>
            c.id === "T1078.004" ? { ...c, catalogRules: rules.map((r) => r.key) } : c,
          ),
        },
      }) as never,
    );
    const w = await mountView();
    await w.find('[data-test="security-mitre-cell-T1078.004"]').trigger("click");
    await flushPromises();
    const listed = () => w.findAll('[data-test^="security-mitre-catalog-bulk-"]');
    expect(listed().length).toBe(50);
    const showAll = w.find('[data-test="security-mitre-catalog-show-all"]');
    expect(showAll.text()).toContain("Show all 169 rules");
    await showAll.trigger("click");
    await flushPromises();
    expect(listed().length).toBe(169);
    expect(w.find('[data-test="security-mitre-catalog-show-all"]').exists()).toBe(false);
    vi.restoreAllMocks();
  });

  it("hides covered techniques under the Gaps view", async () => {
    const w = await mountView();
    await w.find('[data-test="security-mitre-view-gaps"]').trigger("click");
    await flushPromises();
    expect(w.find('[data-test="security-mitre-cell-T1562.008"]').exists()).toBe(false);
    expect(w.find('[data-test="security-mitre-cell-T1078.004"]').exists()).toBe(true);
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
