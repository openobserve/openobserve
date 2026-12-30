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
import { ref } from "vue";
import type { Router } from "vue-router";
import store from "@/test/unit/helpers/store";
import alertsService from "@/services/alerts";
import incidentsService from "@/services/incidents";
import streamService from "@/services/stream";
import { invalidateSiemDetections } from "@/composables/security/useSiemDetections";
import {
  alertListResponse,
  historyResponse,
  historySummaryResponse,
  incident,
  makeSecurityRouter,
  okResponse,
  streamListEntry,
} from "./__fixtures__/securityFixtures";

const sourceNames = ref<string[]>([]);
const sourcesError = ref("");
const sourcesLoading = ref(false);
const refetchSources = vi.hoisted(() => vi.fn(async () => {}));
const awsConfig = vi.hoisted(() => ({ isCloud: "false" }) as Record<string, string>);

vi.mock("@/aws-exports", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/aws-exports")>();
  return {
    default: Object.assign(awsConfig, actual.default, { isEnterprise: "true", isCloud: "false" }),
  };
});
vi.mock("@/services/alerts", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/alerts")>());
});
vi.mock("@/services/incidents", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/incidents")>());
});
vi.mock("@/services/stream", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/stream")>());
});
vi.mock("@/composables/security/useSecuritySources", async () => {
  const { computed } = await import("vue");
  const { sourceRow } = await import("./__fixtures__/securityFixtures");
  const docs: Record<string, number> = { aws_cloudtrail: 311, okta_auth: 243 };
  return {
    useSecuritySources: () => {
      const sources = computed(() => sourceNames.value.map((n) => sourceRow(n, docs[n] ?? 300)));
      return {
        sourceNames,
        sources,
        rows: sources,
        loading: sourcesLoading,
        error: sourcesError,
        load: vi.fn(),
        refetch: refetchSources,
      };
    },
  };
});

import SecurityOverview from "./SecurityOverview.vue";

let wrapper: VueWrapper | null = null;
let router: Router;

const mountView = async () => {
  router = await makeSecurityRouter("/security/overview");
  wrapper = mount(SecurityOverview, { global: { provide: { store }, plugins: [store, router] } });
  await flushPromises();
  return wrapper;
};

beforeEach(() => {
  invalidateSiemDetections();
  sourceNames.value = ["aws_cloudtrail", "okta_auth"];
  sourcesError.value = "";
  sourcesLoading.value = false;
  vi.mocked(alertsService.listByFolderId).mockResolvedValue(alertListResponse() as never);
  vi.mocked(alertsService.getHistorySummary).mockResolvedValue(historySummaryResponse() as never);
  vi.mocked(alertsService.getHistory).mockResolvedValue(historyResponse() as never);
  vi.mocked(streamService.schema).mockResolvedValue(okResponse({ settings: {} }) as never);
  vi.mocked(streamService.nameList).mockResolvedValue(
    okResponse({
      list: [
        streamListEntry("aws_cloudtrail", 311),
        streamListEntry("okta_auth", 243),
        streamListEntry("web_access", 436),
      ],
    }) as never,
  );
  vi.mocked(incidentsService.list).mockImplementation(((_org: string, status: string) =>
    Promise.resolve(
      okResponse(
        status === "open" ? { incidents: [incident()], total: 1 } : { incidents: [], total: 0 },
      ),
    )) as never);
});

afterEach(() => {
  awsConfig.isCloud = "false";
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityOverview", () => {
  const rejectCases = (response: Record<string, unknown>) =>
    vi.mocked(incidentsService.list).mockRejectedValue(
      Object.assign(new Error("denied"), {
        response,
        config: { method: "get", url: "/api/default/alerts/incidents" },
      }),
    );

  it("locks the cases panel when incidents are on and the role is refused", async () => {
    store.state.zoConfig.incidents_enabled = true;
    rejectCases({ status: 403, data: {} });
    try {
      const w = await mountView();
      expect(w.find('[data-test="security-overview-cases-access-lock"]').exists()).toBe(true);
      expect(w.find('[data-test="security-overview-cases"]').text()).not.toContain(
        "Case management is not available",
      );
    } finally {
      delete store.state.zoConfig.incidents_enabled;
    }
  });

  it("reads a 403 as cases unsupported when incidents are off", async () => {
    rejectCases({ status: 403, data: {} });
    const w = await mountView();
    expect(w.find('[data-test="security-overview-cases-access-lock"]').exists()).toBe(false);
    expect(w.find('[data-test="security-overview-cases"]').text()).toContain(
      "Case management is not available",
    );
  });

  it("opens the clicked case, not the case list", async () => {
    const w = await mountView();
    const push = vi.spyOn(router, "push");
    await w.find('[data-test="security-overview-case-inc-svc-deploy"]').trigger("click");
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/security/cases",
        query: expect.objectContaining({ case: "inc-svc-deploy" }),
      }),
    );
  });

  it.each([["Enter"], [" "]])("opens the focused case on %j too", async (key) => {
    const w = await mountView();
    const push = vi.spyOn(router, "push");
    await w.find('[data-test="security-overview-case-inc-svc-deploy"]').trigger("keydown", { key });
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/security/cases",
        query: expect.objectContaining({ case: "inc-svc-deploy" }),
      }),
    );
  });

  it("says the cases failed to load instead of showing no open cases and a 0 tile, and retries", async () => {
    rejectCases({ status: 500, data: {} });
    const w = await mountView();
    expect(w.find('[data-test="security-overview-cases-error"]').exists()).toBe(true);
    expect(w.find('[data-test="security-overview-cases"]').text()).not.toContain("No open cases");
    expect(w.find('[data-test="security-overview-stat-cases"]').text()).toContain("—");
    expect(w.find('[data-test="security-overview-stat-cases"]').text()).not.toMatch(/\b0\b/);
    const calls = vi.mocked(incidentsService.list).mock.calls.length;
    const releases: (() => void)[] = [];
    vi.mocked(incidentsService.list).mockImplementation(
      ((_o: string, status: string) =>
        new Promise((resolve) => {
          releases.push(() =>
            resolve(
              okResponse(
                status === "open"
                  ? { incidents: [incident()], total: 1 }
                  : { incidents: [], total: 0 },
              ),
            ),
          );
        })) as never,
    );
    await w.find('[data-test="security-overview-cases-error-action"]').trigger("click");
    await flushPromises();
    expect(vi.mocked(incidentsService.list).mock.calls.length).toBeGreaterThan(calls);
    expect(w.find('[data-test="security-overview-cases-error"]').exists()).toBe(true);
    expect(w.find('[data-test="security-overview-stat-cases"]').text()).not.toMatch(/\b0\b/);
    releases.forEach((release) => release());
    await flushPromises();
    expect(w.find('[data-test="security-overview-cases-error"]').exists()).toBe(false);
    expect(w.find('[data-test="security-overview-case-inc-svc-deploy"]').exists()).toBe(true);
  });

  it("says the sources failed to load instead of showing the no-sources onboarding, and retries", async () => {
    sourceNames.value = [];
    sourcesError.value = "boom";
    const w = await mountView();
    expect(w.find('[data-test="security-overview-sources-error"]').exists()).toBe(true);
    expect(w.text()).not.toContain("No security sources yet");
    expect(w.find('[data-test="security-overview-stat-quiet"]').text()).not.toMatch(/\b0\b/);
    expect(w.find('[data-test="security-overview-sources"]').text()).not.toContain("0 of 0");
    refetchSources.mockClear();
    await w.find('[data-test="security-overview-sources-error-action"]').trigger("click");
    expect(refetchSources).toHaveBeenCalled();
  });

  it("keeps the sources error and its dash through a retry until the read succeeds", async () => {
    sourceNames.value = [];
    sourcesError.value = "boom";
    const w = await mountView();
    sourcesError.value = "";
    sourcesLoading.value = true;
    await flushPromises();
    expect(w.find('[data-test="security-overview-sources-error"]').exists()).toBe(true);
    expect(w.find('[data-test="security-overview-stat-quiet"]').text()).not.toMatch(/\b0\b/);
    sourcesLoading.value = false;
    await flushPromises();
    expect(w.find('[data-test="security-overview-sources-error"]').exists()).toBe(false);
  });

  it("ignores a second Retry click while the cases retry is still running", async () => {
    rejectCases({ status: 500, data: {} });
    const w = await mountView();
    const calls = () => vi.mocked(incidentsService.list).mock.calls.length;
    vi.mocked(incidentsService.list).mockImplementation((() => new Promise(() => {})) as never);
    const before = calls();
    const retry = w.find('[data-test="security-overview-cases-error-action"]');
    await retry.trigger("click");
    await retry.trigger("click");
    await flushPromises();
    expect(calls()).toBe(before + 2);
  });

  it("drops the cases error once a retry meets a 403 or 404 instead", async () => {
    rejectCases({ status: 500, data: {} });
    const w = await mountView();
    expect(w.find('[data-test="security-overview-cases-error"]').exists()).toBe(true);
    rejectCases({ status: 404, data: {} });
    await w.find('[data-test="security-overview-cases-error-action"]').trigger("click");
    await flushPromises();
    expect(w.find('[data-test="security-overview-cases-error"]').exists()).toBe(false);
    expect(w.find('[data-test="security-overview-cases"]').text()).toContain(
      "Case management is not available",
    );
  });

  it("shows the firing detection, the open case and the selected sources", async () => {
    const w = await mountView();
    expect(w.find('[data-test="security-overview-triage-table"]').text()).toContain(
      "AWS CloudTrail Logging Disabled",
    );
    expect(
      w
        .find(
          '[data-test="security-overview-top-detection-AWS_CloudTrail_Logging_Disabled__aws_cloudtrail"]',
        )
        .text(),
    ).toContain("3");
    expect(w.find('[data-test="security-overview-case-inc-svc-deploy"]').text()).toContain(
      "svc-deploy key used from 185.220.101.47",
    );
    expect(w.find('[data-test="security-overview-source-aws_cloudtrail"]').exists()).toBe(true);
    expect(w.find('[data-test="security-overview-source-okta_auth"]').exists()).toBe(true);
    expect(w.find('[data-test="security-overview-source-web_access"]').exists()).toBe(false);
  });

  it("scopes history to SIEM detections only, never the ordinary CPU alert", async () => {
    await mountView();
    const [, query] = vi.mocked(alertsService.getHistorySummary).mock.calls[0];
    expect(query.alert_ids).toBe("alert-stop-logging,alert-access-key");
    expect(incidentsService.list).toHaveBeenCalledWith("default", "open", 50, 0, undefined, true);
  });

  it("opens the full alert queue filtered to a top detection", async () => {
    const w = await mountView();
    const push = vi.spyOn(router, "push");
    await w
      .find(
        '[data-test="security-overview-top-detection-AWS_CloudTrail_Logging_Disabled__aws_cloudtrail"]',
      )
      .trigger("click");
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/security/alerts",
        query: expect.objectContaining({
          org_identifier: "default",
          q: "AWS_CloudTrail_Logging_Disabled__aws_cloudtrail",
        }),
      }),
    );
  });

  it("tags the header as alpha on Cloud only", async () => {
    awsConfig.isCloud = "true";
    const cloud = await mountView();
    expect(cloud.get('[data-test="alpha-badge"]').text()).toBe("Alpha");
    expect(cloud.get('[data-test="security-overview-title"]').text()).toContain("SOC Overview");
    cloud.unmount();

    awsConfig.isCloud = "false";
    const selfHosted = await mountView();
    expect(selfHosted.get('[data-test="security-overview-title"]').text()).toBe("SOC Overview");
    expect(selfHosted.find('[data-test="alpha-badge"]').exists()).toBe(false);
  });

  it("re-queries a wider window when the range switches to 7 days", async () => {
    const w = await mountView();
    vi.mocked(alertsService.getHistorySummary).mockClear();
    await w.find('[data-test="security-overview-range-7d"]').trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.query.period).toBe("7d");
    const [, query] = vi.mocked(alertsService.getHistorySummary).mock.calls[0];
    expect(query.end_time - query.start_time).toBe(7 * 24 * 3_600_000 * 1000);
  });
});
