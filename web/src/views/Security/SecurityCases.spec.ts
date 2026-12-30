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

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import type { Router } from "vue-router";
import store from "@/test/unit/helpers/store";
import alertsService from "@/services/alerts";
import incidentsService from "@/services/incidents";
import securityCases from "@/services/securityCases";
import securitySigma from "@/services/securitySigma";
import { invalidateSiemDetections } from "@/composables/security/useSiemDetections";
import {
  ATTACKER_IP,
  HOUR_US,
  RULE_STOP_LOGGING,
  alertListResponse,
  grantAll,
  incident,
  incidentGrants,
  makeSecurityRouter,
  nowMicros,
  okResponse,
  readOnly,
  settle,
  triageOnly,
} from "./__fixtures__/securityFixtures";

const toastMock = vi.hoisted(() => vi.fn());

vi.mock("@/aws-exports", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/aws-exports")>();
  return { default: { ...actual.default, isEnterprise: "true" } };
});
vi.mock("@/services/alerts", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/alerts")>());
});
vi.mock("@/services/incidents", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/incidents")>());
});
vi.mock("@/services/securitySigma", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securitySigma")>());
});
vi.mock("@/services/securityCases", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securityCases")>());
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
vi.mock("@/composables/useRcaTrigger", () => ({
  useRcaTrigger: () => ({ requestRca: vi.fn() }),
  default: () => ({ requestRca: vi.fn() }),
}));
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: (...args: unknown[]) => toastMock(...args),
}));
vi.mock("@/lib/overlay/Drawer/ODrawer.vue", async () => {
  const f = await import("./__fixtures__/securityFixtures");
  return f.drawerStubModule;
});

import SecurityCases from "./SecurityCases.vue";

let wrapper: VueWrapper | null = null;
let router: Router;

const okta = incident({
  id: "inc-carol-mfa",
  severity: "P2",
  status: "acknowledged",
  title: "carol@acme.io MFA reset after password spray",
  assigned_to: "dave@acme.io",
  group_values: { actor_alternateid: "carol@acme.io", client_ipaddress: ATTACKER_IP },
});

const STOP_LOGGING = {
  alert_id: "alert-stop-logging",
  alert_name: "AWS_CloudTrail_Logging_Disabled__aws_cloudtrail",
};
const CPU = { alert_id: "alert-cpu", alert_name: "High_CPU_on_web-01" };
/** A detection the caller's alert list lacks: deleted, or in a folder they can't open. */
const GONE = { alert_id: "alert-gone", alert_name: "SEC_P2_Disposable_Email_Signup" };
/** The case that took over from one whose detection was replaced. */
const NEWER = { id: "inc-newer", title: "Disposable Email Signup", status: "open", alert_count: 9 };
/** An unlisted detection whose name a listed one has since taken. */
const REPLACED = { alert_id: "alert-old-stop-logging", alert_name: STOP_LOGGING.alert_name };

const caseDetail = (alerts: { alert_id: string; alert_name: string }[] = [STOP_LOGGING, CPU]) => ({
  ...incident(),
  alerts: [],
  triggers: alerts.map((a) => ({ ...a, alert_fired_at: nowMicros() - HOUR_US })),
});

const mountView = async (start = "/security/cases") => {
  router = await makeSecurityRouter(start);
  wrapper = mount(SecurityCases, { global: { provide: { store }, plugins: [store, router] } });
  await settle();
  return wrapper;
};

const TILE_TOTALS: Record<string, number> = { open: 1, acknowledged: 1, resolved: 4 };
/** The page's search, and the stat tiles' per-status count searches (`limit: 1`). */
const listWithTotals =
  (rows: unknown[] = [incident(), okta], total = rows.length) =>
  async (_org: string, params: any) =>
    okResponse(
      params.limit === 1 && params.status?.length === 1 && !params.select_all
        ? { incidents: [], total: TILE_TOTALS[params.status[0]], capped: false }
        : { incidents: rows, total, capped: false },
    );

const noise = incident({
  id: "inc-gcp-noise",
  severity: "P3",
  status: "open",
  title: "GCP Service Account Key Created",
  group_values: { security_detection: "alert-gcp" },
  entities: [{ kind: "user", value: "ci@acme-prod.iam" }],
});

const ids = (n: number) => Array.from({ length: n }, (_, i) => `inc-${i}`);

const selectPage = (w: VueWrapper) =>
  w.find('[data-test="o2-table-select-all"] button[role="checkbox"]').trigger("click");

const openMenu = async (w: VueWrapper) => {
  const trigger = w.find('[data-test="security-cases-drawer-more"]');
  await trigger.trigger("keydown", { key: "Enter" });
  await settle();
};
const menuItem = (w: VueWrapper, test: string) =>
  w.findAllComponents({ name: "ODropdownItem" }).find((c) => c.attributes("data-test") === test);

const rowOf = (w: VueWrapper, text: string) =>
  w.findAll('[data-test="security-cases-table"] tr').find((tr) => tr.text().includes(text));

beforeEach(() => {
  grantAll();
  invalidateSiemDetections();
  vi.mocked(alertsService.listByFolderId).mockResolvedValue(alertListResponse() as never);
  vi.mocked(incidentsService.list).mockImplementation(((
    _org: string,
    status: string | undefined,
    size: number,
  ) =>
    Promise.resolve(
      okResponse(
        size === 1
          ? { incidents: [], total: { open: 1, acknowledged: 1, resolved: 4 }[status ?? "open"] }
          : { incidents: [incident(), okta], total: 2 },
      ),
    )) as never);
  vi.mocked(securityCases.searchCases).mockImplementation(listWithTotals() as never);
  vi.mocked(incidentsService.get).mockResolvedValue(okResponse(caseDetail()) as never);
  vi.mocked(incidentsService.getEvents).mockResolvedValue(okResponse({ events: [] }) as never);
  vi.mocked(securityCases.getSettings).mockResolvedValue(
    okResponse({ quiet_after_hours: 24 }) as never,
  );
  vi.mocked(incidentsService.updateStatus).mockResolvedValue(okResponse({}) as never);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
  localStorage.clear();
});

describe("SecurityCases", () => {
  it("lists correlated cases with priority, assignee, per-status totals and only an unusual case's reason", async () => {
    const replaced = incident({
      id: "inc-old-signup",
      title: NEWER.title,
      detection_gone: { replaced: true, newer_case: NEWER },
    });
    vi.mocked(securityCases.searchCases).mockImplementation(
      listWithTotals([incident({ detection_gone: { replaced: false } }), okta, replaced]) as never,
    );
    const w = await mountView();
    const svc = rowOf(w, "svc-deploy key used from 185.220.101.47");
    expect(svc?.text()).toContain("P1");
    const carol = rowOf(w, "carol@acme.io MFA reset after password spray");
    expect(carol?.text()).toContain("P2");
    expect(carol?.text()).toContain("dave@acme.io");
    expect(w.find('[data-test="security-cases-stat-resolved"]').text()).toContain("4");
    const reason = w.find('[data-test="security-cases-reason-inc-svc-deploy"]');
    const tag = w.find('[data-test="security-cases-reason-tag-inc-svc-deploy"]');
    expect(reason.attributes("title")).toContain(tag.text());
    expect(reason.attributes("title")).toContain(reason.text().replace(tag.text(), "").trim());
    expect(reason.find("a").exists()).toBe(false);
    expect(w.find('[data-test="security-cases-reason-inc-carol-mfa"]').exists()).toBe(false);
    expect(svc?.text()).not.toContain("inc-svc-deploy");
    // The newer case shares the old one's title, so its link must open it, not the row's own case.
    const link = w.find('[data-test="security-cases-reason-link-inc-old-signup"]');
    expect(link.attributes("href")).toContain(`case=${NEWER.id}`);
    expect(
      w.find('[data-test="security-cases-reason-inc-old-signup"]').attributes("title"),
    ).toContain(NEWER.title);
    for (const press of [
      () => link.trigger("click"),
      () => link.trigger("keydown", { key: " " }),
    ]) {
      await router.replace("/security/cases");
      await settle();
      await press();
      await settle();
      expect(router.currentRoute.value.query.case).toBe(NEWER.id);
    }
    expect(incidentsService.get).not.toHaveBeenCalledWith("default", "inc-old-signup");
  });

  it("locks the list for a role without the incidents read instead of printing the 403", async () => {
    vi.mocked(securityCases.searchCases).mockRejectedValue({
      response: { status: 403, data: "Unauthorized Access" },
      message: "Request failed with status code 403",
      config: { method: "get", url: "/api/default/security/cases/search" },
    });
    const w = await mountView();
    expect(w.find('[data-test="security-cases-access-lock"]').exists()).toBe(true);
    expect(w.text()).not.toContain("Request failed with status code 403");
  });

  it.each([
    {
      shows: "a SIEM detection, hiding an operational alert",
      fired: [STOP_LOGGING, CPU],
      listed: true,
      names: [RULE_STOP_LOGGING.title],
      unavailable: 0,
      alerts: 1,
      links: 1,
      banner: "1 firing from non-security alerts in this case is hidden",
    },
    {
      shows: "its only detection, now unavailable, under its stored name",
      fired: [GONE],
      listed: true,
      names: ["SEC P2 Disposable Email Signup"],
      unavailable: 1,
      alerts: 1,
      links: 0,
      banner: null,
    },
    {
      shows: "an unavailable detection beside a live one under its stored name",
      fired: [STOP_LOGGING, GONE, CPU],
      listed: true,
      names: [RULE_STOP_LOGGING.title, "SEC P2 Disposable Email Signup"],
      unavailable: 1,
      alerts: 2,
      links: 1,
      banner: "1 firing from non-security alerts in this case is hidden",
    },
    {
      shows: "an unavailable detection apart from the listed one that reuses its name",
      fired: [REPLACED, STOP_LOGGING],
      listed: true,
      names: [RULE_STOP_LOGGING.title, "AWS CloudTrail Logging Disabled aws cloudtrail"],
      unavailable: 1,
      alerts: 2,
      links: 1,
      banner: null,
    },
    {
      shows: "every firing by its stored name, claiming nothing, while the alert list is unknown",
      fired: [GONE, CPU],
      listed: false,
      names: ["SEC P2 Disposable Email Signup", "High CPU on web-01"],
      unavailable: 0,
      alerts: 2,
      links: 0,
      banner: null,
    },
    {
      shows: "why it stands apart: its detection was replaced, linking the newer case",
      fired: [GONE],
      listed: false,
      gone: { replaced: true, newer_case: NEWER },
      names: ["SEC P2 Disposable Email Signup"],
      unavailable: 0,
      alerts: 1,
      links: 0,
      banner: null,
      why: [NEWER.id],
    },
  ])("opens a case showing $shows, and the correlated entities", async (row) => {
    if (!row.listed) vi.mocked(alertsService.listByFolderId).mockRejectedValue(new Error("down"));
    vi.mocked(incidentsService.get).mockResolvedValue(
      okResponse({
        ...caseDetail(row.fired),
        ...(row.gone && { detection_gone: row.gone }),
      }) as never,
    );
    const w = await mountView();
    await rowOf(w, "svc-deploy key used")!.trigger("click");
    await flushPromises();
    expect(incidentsService.get).toHaveBeenCalledWith("default", "inc-svc-deploy");
    const drawer = w.find('[data-test="security-cases-drawer"]').text();
    for (const name of row.names) expect(drawer).toContain(name);
    expect(drawer).not.toMatch(/High_CPU|SEC_P2|Not a SIEM rule/);
    expect(drawer.split("Detection unavailable")).toHaveLength(row.unavailable + 1);
    const gone = w.findAll('[data-test="security-cases-drawer-detection-gone"]');
    expect(gone).toHaveLength(row.gone ? 1 : 0);
    const why = w.find('[data-test="security-cases-drawer-why"]');
    expect(why.exists()).toBe(!!row.why);
    if (why.exists()) expect(why.element.parentElement?.querySelector("section")).toBe(why.element);
    const banner = w.find('[data-test="security-cases-hidden-alerts"]');
    expect(banner.exists() ? banner.text() : null).toEqual(
      row.banner && expect.stringContaining(row.banner),
    );
    const tabs = w.findComponent({ name: "SecurityRecordDrawer" }).props("tabs") as {
      name: string;
      count?: number | null;
    }[];
    expect(tabs.find((t) => t.name === "alerts")?.count).toBe(row.alerts);
    expect(w.find('[data-test="security-cases-drawer-entities"]').text()).toContain(ATTACKER_IP);
    expect(w.find('[data-test="security-cases-drawer-no-entities"]').exists()).toBe(false);
    const rows = w.findAll('[data-test^="security-cases-drawer-detection-"]');
    const links = rows.filter((r) => r.attributes("role") === "button");
    expect(links).toHaveLength(row.links);
    for (const plain of rows.filter((r) => !links.includes(r))) await plain.trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.path).toBe("/security/cases");
    if (!row.why) return;
    const whyLinks = w.findAll('[data-test="security-cases-drawer-why-link"]');
    expect(whyLinks.map((l) => l.text())).toEqual([expect.stringContaining(NEWER.title)]);
    await whyLinks[0].trigger("click");
    await settle();
    expect(router.currentRoute.value.query.case).toBe(row.why[0]);
  });

  it("moves an open case to investigating", async () => {
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    await w.find('[data-test="security-cases-drawer-status-acknowledged"]').trigger("click");
    await flushPromises();
    expect(incidentsService.updateStatus).toHaveBeenCalledWith(
      "default",
      "inc-svc-deploy",
      "acknowledged",
    );
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
  });

  it("hides status, priority, comment and analysis controls without triage access", async () => {
    readOnly();
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    expect(w.find('[data-test="security-cases-drawer"]').text()).toContain("svc-deploy");
    expect(w.find('[data-test="security-cases-drawer-status-acknowledged"]').exists()).toBe(false);
    expect(w.find('[data-test="security-cases-drawer-status-resolved"]').exists()).toBe(false);
    expect(w.find('[data-test="security-cases-drawer-priority"]').exists()).toBe(false);
    expect(w.find('[data-test="security-cases-drawer-comment"]').exists()).toBe(false);
    expect(w.find('[data-test="security-cases-drawer-run-analysis"]').exists()).toBe(false);
    expect(w.find('[data-test="security-cases-drawer-escalate"]').exists()).toBe(false);
  });

  it("lets a triage-only analyst comment on and acknowledge a case", async () => {
    triageOnly();
    vi.mocked(incidentsService.postComment).mockResolvedValue(okResponse({}) as never);
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    w.findComponent({ name: "SecurityRecordDrawer" }).vm.$emit("update:tab", "timeline");
    await flushPromises();
    await w.find('[data-test="security-cases-drawer-comment-field"]').setValue("Checked the key");
    await w.find('[data-test="security-cases-drawer-post-comment"]').trigger("click");
    await flushPromises();
    expect(incidentsService.postComment).toHaveBeenCalledWith(
      "default",
      "inc-svc-deploy",
      "Checked the key",
    );
    await w.find('[data-test="security-cases-drawer-status-acknowledged"]').trigger("click");
    await flushPromises();
    expect(incidentsService.updateStatus).toHaveBeenCalledWith(
      "default",
      "inc-svc-deploy",
      "acknowledged",
    );
  });

  it("tags a backfill-only case as historical in the list and the drawer", async () => {
    vi.mocked(securityCases.searchCases).mockResolvedValue(
      okResponse({
        incidents: [incident({ historical: true }), okta],
        total: 2,
        capped: false,
      }) as never,
    );
    vi.mocked(incidentsService.get).mockResolvedValue(
      okResponse({ ...caseDetail(), historical: true }) as never,
    );
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    expect(w.find('[data-test="security-cases-historical-inc-svc-deploy"]').text()).toContain(
      "Historical (backfill)",
    );
    expect(w.find('[data-test="security-cases-historical-inc-carol-mfa"]').exists()).toBe(false);
    expect(w.find('[data-test="security-cases-drawer-historical"]').exists()).toBe(true);
  });

  it("shows no duration for one moment of activity and the time a closed case took", async () => {
    const at = nowMicros() - 3 * HOUR_US;
    const closed = {
      ...caseDetail(),
      status: "resolved",
      first_alert_at: at,
      last_alert_at: at,
      created_at: at,
      resolved_at: at + 34 * 60_000_000,
    };
    vi.mocked(incidentsService.get).mockResolvedValue(okResponse(closed) as never);
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    const drawer = w.find('[data-test="security-cases-drawer"]').text();
    expect(drawer).toMatch(/Duration\s*—/);
    expect(drawer).toContain("Time to close");
    expect(drawer).toContain("34");
  });

  it("reads an open case quiet past the org's period as no new alerts, and a closed one by its time", async () => {
    vi.mocked(securityCases.searchCases).mockImplementation(
      listWithTotals([
        incident({ status: "open", last_alert_at: nowMicros() - 50 * HOUR_US }),
        { ...okta, status: "resolved", last_alert_at: nowMicros() - 50 * HOUR_US },
      ]) as never,
    );
    const w = await mountView();
    expect(w.find('[data-test="security-cases-quiet-inc-svc-deploy"]').text()).toBe(
      "No new alerts · 2 d",
    );
    expect(w.find('[data-test="security-cases-quiet-inc-carol-mfa"]').exists()).toBe(false);
  });

  it("says the quiet label is unavailable when case settings fail, instead of guessing a period", async () => {
    vi.mocked(securityCases.getSettings).mockRejectedValue(new Error("down"));
    vi.mocked(securityCases.searchCases).mockImplementation(
      listWithTotals([
        incident({ status: "open", last_alert_at: nowMicros() - 50 * HOUR_US }),
      ]) as never,
    );
    const w = await mountView();
    await vi.waitFor(() =>
      expect(w.find('[data-test="security-cases-quiet-unavailable"]').exists()).toBe(true),
    );
    expect(w.find('[data-test="security-cases-quiet-inc-svc-deploy"]').exists()).toBe(false);
    vi.mocked(securityCases.getSettings).mockResolvedValue(
      okResponse({ quiet_after_hours: 24 }) as never,
    );
    await w.find('[data-test="security-cases-quiet-unavailable"]').trigger("click");
    await vi.waitFor(() =>
      expect(w.find('[data-test="security-cases-quiet-inc-svc-deploy"]').exists()).toBe(true),
    );
    expect(w.find('[data-test="security-cases-quiet-unavailable"]').exists()).toBe(false);
  });

  it("escalates a case to an incident from the case header", async () => {
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    await w.find('[data-test="security-cases-drawer-escalate"]').trigger("click");
    await settle();
    expect(w.findComponent({ name: "SecurityCaseEscalateDialog" }).props()).toMatchObject({
      open: true,
      caseId: "inc-svc-deploy",
    });
  });

  it("hides Escalate from an analyst who may neither open nor link an incident", async () => {
    triageOnly();
    incidentGrants(false, false);
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    expect(w.find('[data-test="security-cases-drawer"]').text()).toContain("svc-deploy");
    expect(w.find('[data-test="security-cases-drawer-escalate"]').exists()).toBe(false);
  });

  it("lets an analyst with incidents update only link, not open, an incident", async () => {
    triageOnly();
    incidentGrants(false, true);
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    await w.find('[data-test="security-cases-drawer-escalate"]').trigger("click");
    await settle();
    expect(w.findComponent({ name: "SecurityCaseEscalateDialog" }).props()).toMatchObject({
      open: true,
      canOpenNew: false,
      canLink: true,
    });
  });

  it("shows a linked case's incident on its row and in its header, where the action was", async () => {
    vi.mocked(securityCases.searchCases).mockImplementation(
      listWithTotals([incident({ linked_ids: ["inc-9"] }), okta]) as never,
    );
    vi.mocked(incidentsService.get).mockResolvedValue(
      okResponse({ ...caseDetail(), linked_ids: ["inc-9"] }) as never,
    );
    const linked = await mountView("/security/cases?case=inc-svc-deploy");
    expect(linked.find('[data-test="security-cases-drawer-escalate"]').exists()).toBe(false);
    const tags = linked.findAll('[data-test="linked-incident-link"]');
    expect(tags).toHaveLength(2);
    expect(tags.map((tag) => tag.attributes("aria-label"))).not.toContainEqual(
      expect.stringContaining("inc-9"),
    );
  });

  const splitCase = (n: number) =>
    incident({
      id: `inc-split-${n}`,
      title: `Probe on 203.0.113.${n}`,
      entity: `203.0.113.${n}`,
      entity_kind: "ip",
    });
  const linkEvent = (timestamp: number, type: string, id: string, ip?: string) => ({
    timestamp,
    type,
    data: { incident_id: id, ...(ip ? { entity: { kind: "ip", value: ip } } : {}) },
  });
  const splitOut = (...n: number[]) =>
    n.map((i) => linkEvent(i, "PromotedTo", i ? `inc-split-${i}` : "inc-unloaded"));
  const DETECTION = "AWS CloudTrail Logging Disabled";
  const TIMELINE = '[data-test="security-cases-drawer-timeline"]';
  const inTimeline = (c: { element: Element }) => !!c.element.closest(TIMELINE);
  // Each header chip by its title, split-out entity or detection, or null for one named by which way it points.
  it.each([
    {
      label: "the case it continues and the one it recurred as",
      events: [
        linkEvent(1, "ContinuationOf", "inc-carol-mfa"),
        linkEvent(2, "RecurredAs", "inc-unloaded"),
      ],
      chips: { continues: [okta.title], recurredAs: [null] },
      timeline: [okta.title],
      more: 0,
      box: 0,
    },
    {
      label: "the detection's case it was split from, not loaded",
      events: [linkEvent(1, "PromotedFrom", "inc-unloaded")],
      chips: { promotedFrom: [DETECTION] },
      timeline: [DETECTION],
      more: 0,
      box: 0,
    },
    {
      label: "split-out cases named by the entity each event carries, none loaded",
      events: [
        linkEvent(1, "PromotedTo", "inc-unloaded-1", "203.0.113.7"),
        linkEvent(2, "PromotedTo", "inc-unloaded-2", "203.0.113.8"),
      ],
      chips: { promotedTo: ["203.0.113.8", "203.0.113.7"] },
      tips: [`${DETECTION} on 203.0.113.8`, `${DETECTION} on 203.0.113.7`],
      timeline: ["203.0.113.7", "203.0.113.8"],
      more: 0,
      box: 2,
    },
    {
      label: "three split-out cases from an older server, one not loaded",
      events: splitOut(1, 2, 0),
      chips: { promotedTo: ["203.0.113.2", "203.0.113.1", null] },
      tips: ["Probe on 203.0.113.2", "Probe on 203.0.113.1"],
      timeline: ["203.0.113.1", "203.0.113.2"],
      more: 0,
      box: 2,
    },
    {
      label: "many split-out cases",
      events: splitOut(1, 2, 3, 4, 5),
      chips: { promotedTo: ["203.0.113.5", "203.0.113.4"] },
      tips: ["Probe on 203.0.113.5", "Probe on 203.0.113.4"],
      timeline: ["203.0.113.1", "203.0.113.5"],
      more: 3,
      box: 2,
    },
  ])(
    "links $label by name, never by id",
    async ({ events, chips, tips = [], timeline, more, box }) => {
      vi.mocked(securityCases.searchCases).mockImplementation(
        listWithTotals([incident(), okta, ...[1, 2, 3, 4, 5].map(splitCase)]) as never,
      );
      vi.mocked(incidentsService.get).mockResolvedValue(
        okResponse({
          ...caseDetail(),
          group_values: { security_detection: STOP_LOGGING.alert_id },
        }) as never,
      );
      vi.mocked(incidentsService.getEvents).mockResolvedValue(okResponse({ events }) as never);
      const w = await mountView("/security/cases?case=inc-svc-deploy");
      const drawer = () => w.findComponent({ name: "SecurityRecordDrawer" });
      const whyLinks = w.findAll('[data-test="security-cases-drawer-why-link"]');
      expect(whyLinks).toHaveLength(box);
      whyLinks.forEach((l) => expect(l.text()).not.toMatch(/inc-/));
      const rest = w.find('[data-test="security-cases-drawer-split-more"]');
      expect(rest.exists()).toBe(more > 0);
      if (more) {
        expect(rest.text()).toContain(String(more));
        await rest.trigger("click");
      } else drawer().vm.$emit("update:tab", "timeline");
      await flushPromises();
      expect(drawer().props("tab")).toBe("timeline");
      const header = (key: string) =>
        w.findAll(`[data-test="linked-${key}-link"]`).filter((c) => !inTimeline(c));
      for (const [key, titles] of Object.entries(chips)) {
        const shown = header(key).map((c) => c.text());
        expect(shown).toHaveLength(titles.length);
        titles.forEach((title, i) => {
          if (title) expect(shown[i]).toContain(title);
          expect(shown[i]).not.toMatch(/inc-/);
        });
      }
      tips.forEach((title, i) => {
        expect(header("promotedTo")[i].attributes("aria-label")).toBe(title);
        expect(header("promotedTo")[i].text()).not.toContain(title);
      });
      const text = w.find(TIMELINE).text();
      timeline.forEach((name) => expect(text).toContain(name));
      const splits = events.filter((e) => e.type.startsWith("Promoted"));
      const entryLinks = w
        .find(TIMELINE)
        .findAll('[data-test="linked-promotedTo-link"], [data-test="linked-promotedFrom-link"]');
      expect(entryLinks).toHaveLength(splits.length);
      if (!splits.length) return;
      const oldest = [...splits].sort((a, b) => a.timestamp - b.timestamp)[0];
      await entryLinks.at(-1)!.trigger("click");
      await settle();
      expect(router.currentRoute.value.query.case).toBe(oldest.data.incident_id);
    },
  );

  const related = (id: string, title: string | null, values: string[], count = values.length) => ({
    id,
    title,
    status: "open",
    severity: "P2",
    last_alert_at: nowMicros(),
    shared: values.map((value) => ({ kind: value.includes(".") ? "ip" : "user", value })),
    shared_count: count,
  });
  it.each([
    { label: "no related cases", cases: [], more: 0 },
    {
      label: "one untitled",
      cases: [related("inc-a", null, ["198.51.100.127", "198.51.100.128"])],
      more: 0,
    },
    {
      label: "ten and more",
      cases: [
        related("inc-b", "Known-Bad IP Probing Our Hosts", ["198.51.100.9", "carol", "dave"], 5),
        ...ids(9).map((id, i) => related(id, `Probe ${i + 1}`, ["198.51.100.9"])),
      ],
      more: 4,
    },
  ])("lists $label in the overview, by title and shared entities", async ({ cases, more }) => {
    vi.mocked(incidentsService.get).mockResolvedValue(
      okResponse({ ...caseDetail(), related_cases: cases, related_more: more }) as never,
    );
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    expect(w.find('[data-test="security-cases-drawer-related"]').exists()).toBe(cases.length > 0);
    const rows = w.findAll('[data-test="security-cases-drawer-related-case"]');
    expect(rows).toHaveLength(cases.length);
    cases.forEach((c, i) => {
      const text = rows[i].text();
      expect(text).not.toContain(c.id);
      if (c.title) expect(text).toContain(c.title);
      const title = rows[i].find("[title]").attributes("title");
      expect(title).toBe(c.title ?? rows[i].find("[title]").text());
      c.shared.forEach((e) => expect(text).toContain(e.value));
      const extra = c.shared_count - c.shared.length;
      expect(text).toMatch(new RegExp(`\\b${c.shared_count} [a-z]`));
      if (extra) expect(text).toMatch(new RegExp(`\\b${extra} [a-z]`));
    });
    const rest = w.find('[data-test="security-cases-drawer-related-more"]');
    expect(rest.exists()).toBe(more > 0);
    if (more) expect(rest.text()).toContain(String(more));
    if (!cases.length) return;
    await rows[0].trigger("click");
    await settle();
    expect(router.currentRoute.value.query.case).toBe(cases[0].id);
  });

  it.each([
    { calls: ["fail", "ok"], actions: ["retry"] },
    { calls: ["fail", "ok"], actions: ["note"] },
    { calls: ["ok", "fail", "ok"], actions: ["note", "retry"] },
  ] as const)(
    "links a case to the case it continues, with timeline loads $calls after $actions",
    async ({ calls, actions }) => {
      const timeline = okResponse({
        events: [{ timestamp: 1, type: "ContinuationOf", data: { incident_id: "inc-carol-mfa" } }],
      });
      calls.forEach((c) =>
        c === "ok"
          ? vi.mocked(incidentsService.getEvents).mockResolvedValueOnce(timeline as never)
          : vi.mocked(incidentsService.getEvents).mockRejectedValueOnce(new Error("down")),
      );
      vi.mocked(incidentsService.postComment).mockResolvedValue(okResponse({}) as never);
      const w = await mountView("/security/cases?case=inc-svc-deploy");
      w.findComponent({ name: "SecurityRecordDrawer" }).vm.$emit("update:tab", "timeline");
      await flushPromises();
      const showTab = async (tab: string) => {
        w.findComponent({ name: "SecurityRecordDrawer" }).vm.$emit("update:tab", tab);
        await flushPromises();
      };
      const expectLoaded = async (ok: boolean) => {
        expect(w.find('[data-test="security-cases-drawer-links-error"]').exists()).toBe(!ok);
        expect(w.find('[data-test="security-cases-drawer-timeline-error"]').exists()).toBe(!ok);
        expect(w.find('[data-test="linked-continues-link"]').exists()).toBe(ok);
        await showTab("overview");
        expect(w.find('[data-test="security-cases-drawer-why-error"]').exists()).toBe(!ok);
        await showTab("timeline");
      };
      await expectLoaded(calls[0] === "ok");
      for (const [i, action] of actions.entries()) {
        if (action === "retry") {
          await w.find('[data-test="security-cases-drawer-links-error"] button').trigger("click");
        } else {
          await w.find('[data-test="security-cases-drawer-comment-field"]').setValue("Checked");
          await w.find('[data-test="security-cases-drawer-post-comment"]').trigger("click");
        }
        await settle();
        await expectLoaded(calls[i + 1] === "ok");
      }
      await w.find('[data-test="linked-continues-link"]').trigger("click");
      await settle();
      expect(router.currentRoute.value.query.case).toBe("inc-carol-mfa");
      router.back();
      await settle();
      expect(router.currentRoute.value.query.case).toBe("inc-svc-deploy");
      await router.push({ query: { org_identifier: "default" } });
      await settle();
      expect(w.findComponent({ name: "SecurityRecordDrawer" }).exists()).toBe(false);
      expect(router.currentRoute.value.query.case).toBeUndefined();
    },
  );

  it("lets an outside URL win over a held page write, keeping typed search across a case link", async () => {
    const w = await mountView("/security/cases?org_identifier=default");
    // Holds and records the next navigation, so a page write is pending while the URL changes from outside.
    const holdNext = () => {
      let release!: () => void;
      let enter!: (query: unknown) => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const entered = new Promise<unknown>((resolve) => (enter = resolve));
      let first = true;
      const remove = router.beforeEach((to) =>
        first ? ((first = false), enter(to.query), held) : true,
      );
      return { entered, done: () => (release(), remove()) };
    };
    const drawer = () => w.findComponent({ name: "SecurityRecordDrawer" });
    // Time moves only when the test advances it; on the wall clock, CI load stretches every wait
    // and can fire the debounce mid-step.
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const pastDebounce = () => vi.advanceTimersByTimeAsync(350);
    const settleFake = async () => {
      await flushPromises();
      await vi.advanceTimersByTimeAsync(60);
      await flushPromises();
    };
    let hold = holdNext();
    await w.find('[data-test="security-cases-search"] input').setValue("svc");
    await pastDebounce();
    expect(await hold.entered).toEqual({ org_identifier: "default", q: "svc" });
    await router.push({ query: { org_identifier: "default", case: "inc-carol-mfa" } });
    await settleFake();
    hold.done();
    await settleFake();
    expect(drawer().exists()).toBe(true);
    const searchBox = () =>
      (w.find('[data-test="security-cases-search"] input').element as HTMLInputElement).value;
    await pastDebounce();
    await settleFake();
    expect(router.currentRoute.value.query).toEqual({
      org_identifier: "default",
      case: "inc-carol-mfa",
      q: "svc",
    });
    expect(searchBox()).toBe("svc");
    hold = holdNext();
    drawer().vm.$emit("close");
    await flushPromises();
    expect(await hold.entered).toEqual({ org_identifier: "default", q: "svc" });
    const rows = w.findAll('[data-test="security-cases-table"] tbody tr');
    await rows.find((r) => r.text().includes(incident().title))!.trigger("click");
    await settleFake();
    expect(router.currentRoute.value.query.case).toBe("inc-svc-deploy");
    await router.push({ query: { org_identifier: "default", q: "svc" } });
    await settleFake();
    hold.done();
    await settleFake();
    expect(drawer().exists()).toBe(false);
    expect(router.currentRoute.value.query.case).toBeUndefined();
    const row = (title: string) =>
      w
        .findAll('[data-test="security-cases-table"] tbody tr')
        .find((r) => r.text().includes(title))!;
    await router.push({ query: { org_identifier: "default", q: "svc", case: "inc-carol-mfa" } });
    await settleFake();
    const listCalls = () =>
      vi.mocked(securityCases.searchCases).mock.calls.filter(([, p]) => p.limit !== 1).length;
    const before = listCalls();
    hold = holdNext();
    await row(incident().title).trigger("click");
    expect(await hold.entered).toEqual({
      org_identifier: "default",
      q: "svc",
      case: "inc-svc-deploy",
    });
    await router.push({
      query: { org_identifier: "default", q: "x", priority: "P1", case: "inc-carol-mfa" },
    });
    await settleFake();
    hold.done();
    await settleFake();
    expect(router.currentRoute.value.query).toMatchObject({
      case: "inc-carol-mfa",
      q: "x",
      priority: "P1",
    });
    expect(searchBox()).toBe("x");
    await pastDebounce();
    expect(listCalls()).toBe(before + 1);
    expect(vi.mocked(securityCases.searchCases).mock.lastCall?.[1]).toMatchObject({
      q: "x",
      priority: ["P1"],
    });
    expect(row(okta.title).classes()).toContain("!bg-table-row-selected-bg");
    expect(row(incident().title).classes()).not.toContain("!bg-table-row-selected-bg");
  });

  it.each([
    { newer: "ok", older: "fail" },
    { newer: "fail", older: "ok" },
  ] as const)(
    "keeps the newest timeline refresh when an older one settles $older after it",
    async ({ newer, older }) => {
      const timeline = okResponse({
        events: [{ timestamp: 1, type: "ContinuationOf", data: { incident_id: "inc-carol-mfa" } }],
      });
      const pending = [0, 1].map(() => {
        let ok!: () => void;
        let fail!: () => void;
        const promise = new Promise((res, rej) => {
          ok = () => res(timeline);
          fail = () => rej(new Error("down"));
        });
        return { promise, ok, fail };
      });
      vi.mocked(incidentsService.getEvents)
        .mockResolvedValueOnce(timeline as never)
        .mockReturnValueOnce(pending[0].promise as never)
        .mockReturnValueOnce(pending[1].promise as never);
      vi.mocked(incidentsService.postComment).mockResolvedValue(okResponse({}) as never);
      const w = await mountView("/security/cases?case=inc-svc-deploy");
      w.findComponent({ name: "SecurityRecordDrawer" }).vm.$emit("update:tab", "timeline");
      await flushPromises();
      for (const note of ["First", "Second"]) {
        await w.find('[data-test="security-cases-drawer-comment-field"]').setValue(note);
        await w.find('[data-test="security-cases-drawer-post-comment"]').trigger("click");
        await flushPromises();
      }
      pending[1][newer]();
      await flushPromises();
      pending[0][older]();
      await settle();
      expect(w.find('[data-test="security-cases-drawer-links-error"]').exists()).toBe(
        newer === "fail",
      );
      expect(w.find('[data-test="linked-continues-link"]').exists()).toBe(newer === "ok");
    },
  );

  it("offers case settings to a Security admin", async () => {
    const w = await mountView();
    await w.find('[data-test="security-cases-settings"]').trigger("click");
    await settle();
    expect(w.findComponent({ name: "SecurityCaseSettingsDialog" }).props("open")).toBe(true);
  });

  it("shows case settings read-only to an analyst who cannot administer Security", async () => {
    triageOnly();
    const w = await mountView();
    await w.find('[data-test="security-cases-settings"]').trigger("click");
    await settle();
    expect(w.findComponent({ name: "SecurityCaseSettingsDialog" }).props("readOnly")).toBe(true);
  });
  it("searches every page on the server with the filters and keeps them in the URL", async () => {
    await mountView("/security/cases?priority=P1,P2&assignee=none&detection=alert-stop-logging");
    // Time moves only when the test advances it; on the wall clock, CI load stretches every wait
    // and can fire the debounce mid-step.
    vi.useFakeTimers();
    try {
      expect(securityCases.searchCases).toHaveBeenCalledWith("default", {
        status: ["open", "acknowledged"],
        priority: ["P1", "P2"],
        alert_id: ["alert-stop-logging"],
        assignee: "none",
        limit: 50,
        offset: 0,
      });
      const box = (name: string) => wrapper!.find(`[data-test="security-cases-${name}"] input`);
      const listCalls = () =>
        vi.mocked(securityCases.searchCases).mock.calls.filter(([, p]) => p.limit !== 1);
      const before = listCalls().length;
      const replace = vi.spyOn(router, "replace");
      for (const text of ["s", "sv", "svc-deploy"]) {
        await box("search").setValue(text);
        await flushPromises();
      }
      await box("filter-entity").setValue("10.0.0.5");
      expect(replace).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(400);
      await flushPromises();
      expect(listCalls().slice(before)).toEqual([
        ["default", expect.objectContaining({ q: "svc-deploy", entity: "10.0.0.5", offset: 0 })],
      ]);
      expect(replace).toHaveBeenCalledTimes(1);
      expect(router.currentRoute.value.query).toMatchObject({
        priority: "P1,P2",
        assignee: "none",
        detection: "alert-stop-logging",
        q: "svc-deploy",
        entity: "10.0.0.5",
      });
      await box("search").setValue("svc-deploy-2");
      await router.push({ query: { ...router.currentRoute.value.query, q: "okta" } });
      await vi.advanceTimersByTimeAsync(400);
      await flushPromises();
      expect((box("search").element as HTMLInputElement).value).toBe("okta");
      expect(router.currentRoute.value.query.q).toBe("okta");
      expect(listCalls().at(-1)?.[1]).toMatchObject({ q: "okta" });
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const hold = router.beforeEach((to) => (to.query.q === "a" ? held : true));
      await box("search").setValue("a");
      await vi.advanceTimersByTimeAsync(400);
      hold();
      await box("search").setValue("ab");
      await box("filter-entity").setValue("10.0.0.9");
      await router.push({ query: { ...router.currentRoute.value.query, q: "a" } });
      release();
      await vi.advanceTimersByTimeAsync(400);
      await flushPromises();
      expect((box("search").element as HTMLInputElement).value).toBe("a");
      expect((box("filter-entity").element as HTMLInputElement).value).toBe("10.0.0.5");
      expect(router.currentRoute.value.query).toMatchObject({ q: "a", entity: "10.0.0.5" });
      expect(listCalls().at(-1)?.[1]).toMatchObject({ q: "a", entity: "10.0.0.5" });
      await box("search").setValue("abc");
      await router.push({ query: { ...router.currentRoute.value.query, case: "inc-carol-mfa" } });
      await vi.advanceTimersByTimeAsync(400);
      await flushPromises();
      expect((box("search").element as HTMLInputElement).value).toBe("abc");
      expect(router.currentRoute.value.query).toMatchObject({ q: "abc", case: "inc-carol-mfa" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes a URL carrying an earlier mount's write tag as written from outside", async () => {
    const w = await mountView("/security/cases?q=svc");
    const firstTag = router.options.history.state.casesWrite;
    // Without a tag the replay below reads as outside anyway, and the test would prove nothing.
    expect(firstTag).toBeTruthy();
    vi.useFakeTimers();
    try {
      // A second app keeps the router started, as the real app does while the page remounts.
      wrapper = mount(SecurityCases, { global: { provide: { store }, plugins: [store, router] } });
      w.unmount();
      await flushPromises();
      const box = wrapper.find('[data-test="security-cases-search"] input');
      await box.setValue("zz");
      await router.replace({
        query: { ...router.currentRoute.value.query, q: "ext" },
        state: { casesWrite: firstTag },
      });
      await vi.advanceTimersByTimeAsync(400);
      await flushPromises();
      expect((box.element as HTMLInputElement).value).toBe("ext");
      expect(router.currentRoute.value.query.q).toBe("ext");
    } finally {
      vi.useRealTimers();
    }
  });

  it("filters by status through the stat tiles", async () => {
    const w = await mountView();
    await w.find('[data-test="security-cases-stat-resolved"]').trigger("click");
    await settle();
    expect(securityCases.searchCases).toHaveBeenCalledWith(
      "default",
      expect.objectContaining({ status: ["resolved"], limit: 50 }),
    );
  });

  it("counts the stat tiles under the active filters other than status", async () => {
    const w = await mountView("/security/cases?priority=P3&detection=alert-gcp,alert-cpu");
    for (const status of ["open", "acknowledged", "resolved"]) {
      expect(securityCases.searchCases).toHaveBeenCalledWith("default", {
        priority: ["P3"],
        alert_id: ["alert-gcp", "alert-cpu"],
        status: [status],
        limit: 1,
      });
    }
    expect(w.find('[data-test="security-cases-stat-resolved"]').text()).toContain("4");
  });

  it("counts a case's entities over the first two, a searched one first and in bold", async () => {
    vi.mocked(securityCases.searchCases).mockImplementation(
      listWithTotals([
        incident({
          entity: "185.220.101.47",
          entity_kind: "ip",
          entities: [
            { kind: "ip", value: "185.220.101.47" },
            { kind: "user", value: "svc-deploy" },
          ],
        }),
        noise,
      ]) as never,
    );
    const w = await mountView("/security/cases?entity=svc");
    const cell = w.find('[data-test="security-cases-entity-inc-svc-deploy"]');
    expect(cell.text()).toContain("2 entities");
    expect(cell.text()).toContain("svc-deploy, 185.220.101.47");
    expect(cell.find(".font-bold").text()).toBe("svc-deploy");
    expect(w.find('[data-test="security-cases-entity-inc-gcp-noise"]').text()).toContain(
      "ci@acme-prod.iam",
    );
  });

  it("offers to select every matching case once the page is selected", async () => {
    vi.mocked(securityCases.searchCases).mockImplementation((async (_org: string, params: any) =>
      okResponse(
        params.select_all && params.priority
          ? { incidents: [], total: 0, ids: [], capped: false }
          : params.select_all
            ? { incidents: [], total: 1500, ids: ids(1000), capped: true }
            : { incidents: [incident(), okta], total: 1500, capped: false },
      )) as never);
    const w = await mountView();
    selectPage(w);
    await settle();
    expect(w.find('[data-test="security-cases-selection-page"]').text()).toContain(
      "All 2 cases on this page are selected.",
    );
    await w.find('[data-test="security-cases-selection-page-action"]').trigger("click");
    await settle();
    expect(securityCases.searchCases).toHaveBeenCalledWith(
      "default",
      expect.objectContaining({ select_all: true }),
    );
    expect(w.find('[data-test="security-cases-selection-capped"]').text()).toContain(
      "Only the first 1,000 matching cases are selected.",
    );
    await w.findComponent({ name: "SecurityCaseBulkBar" }).vm.$emit("priority", "P1");
    await settle();
    expect(securityCases.bulkUpdate).toHaveBeenCalledWith("default", {
      ids: ids(1000),
      action: "priority",
      severity: "P1",
    });
  });

  it("leaves P1/P2 cases out of a bulk close unless included, and lists every case's outcome", async () => {
    vi.mocked(securityCases.searchCases).mockImplementation(
      listWithTotals([incident(), okta, noise]) as never,
    );
    vi.mocked(securityCases.bulkUpdate).mockResolvedValue(
      okResponse({ updated: ["inc-gcp-noise"], failed: [] }) as never,
    );
    const w = await mountView();
    selectPage(w);
    await settle();
    await w.find('[data-test="security-cases-bulk-close"]').trigger("click");
    await settle();
    const dialog = w
      .findAllComponents({ name: "SecurityCaseCloseDialog" })
      .find((d) => d.props("count") === 3)!;
    expect(dialog.props("open")).toBe(true);
    expect(dialog.props("high")).toEqual([
      expect.objectContaining({ id: "inc-svc-deploy", priority: "P1" }),
      expect.objectContaining({ id: "inc-carol-mfa", priority: "P2" }),
    ]);
    const listCalls = vi.mocked(securityCases.searchCases).mock.calls.length;
    const form = {
      verdict: "benign",
      reason: "Office NAT",
      suppressMinutes: 0,
      includeHigh: false,
    };
    await expect(dialog.props("close")(form)).resolves.toBe(false);
    await settle();
    expect(securityCases.bulkUpdate).toHaveBeenCalledWith("default", {
      ids: ["inc-gcp-noise"],
      action: "close",
      verdict: "benign",
      reason: "Office NAT",
    });
    expect(dialog.props("results")).toEqual([
      expect.objectContaining({ id: "inc-svc-deploy", outcome: "skipped" }),
      expect.objectContaining({ id: "inc-carol-mfa", outcome: "skipped" }),
      expect.objectContaining({
        id: "inc-gcp-noise",
        outcome: "updated",
        entity: "ci@acme-prod.iam",
      }),
    ]);
    expect(vi.mocked(securityCases.searchCases).mock.calls.length).toBeGreaterThan(listCalls);
  });

  it("closes P1/P2 cases only when the analyst includes them", async () => {
    vi.mocked(securityCases.searchCases).mockImplementation(
      listWithTotals([incident(), noise]) as never,
    );
    vi.mocked(securityCases.bulkUpdate).mockResolvedValue(
      okResponse({
        updated: ["inc-svc-deploy", "inc-gcp-noise"],
        failed: [],
        results: [
          { id: "inc-svc-deploy", outcome: "updated", priority: "P1" },
          { id: "inc-gcp-noise", outcome: "updated", priority: "P3", error: "suppress refused" },
        ],
      }) as never,
    );
    const w = await mountView();
    selectPage(w);
    await settle();
    await w.find('[data-test="security-cases-bulk-close-suppress"]').trigger("click");
    await settle();
    const dialog = w
      .findAllComponents({ name: "SecurityCaseCloseDialog" })
      .find((d) => d.props("count") === 2)!;
    expect(dialog.props("suppressPreset")).toBe(true);
    await dialog.props("close")({
      verdict: "benign",
      reason: "Pen test",
      suppressMinutes: 1440,
      includeHigh: true,
    });
    await settle();
    expect(securityCases.bulkUpdate).toHaveBeenCalledWith("default", {
      ids: ["inc-svc-deploy", "inc-gcp-noise"],
      action: "close",
      verdict: "benign",
      reason: "Pen test",
      include_high: true,
      suppress_minutes: 1440,
    });
    expect(dialog.props("results")[1]).toMatchObject({
      outcome: "updated",
      error: "suppress refused",
    });
  });

  it("drops a select-all reply that lands after the filter changed", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(securityCases.searchCases).mockImplementation((async (org: string, params: any) => {
      if (!params.select_all) return listWithTotals([incident(), okta], 1500)(org, params);
      if (params.priority) return okResponse({ incidents: [], total: 0, ids: [], capped: false });
      await held;
      return okResponse({ incidents: [], total: 1500, ids: ids(1000), capped: true });
    }) as never);
    const w = await mountView();
    selectPage(w);
    await settle();
    await w.find('[data-test="security-cases-selection-page-action"]').trigger("click");
    await w.find('[data-test="security-cases-stat-resolved"]').trigger("click");
    await settle();
    release();
    await settle();
    expect(w.find('[data-test="security-cases-selection-capped"]').exists()).toBe(false);
    expect(w.findComponent({ name: "SecurityCaseBulkBar" }).exists()).toBe(false);
  });

  it("leaves P1/P2 matches out of select all matching until the analyst includes them", async () => {
    vi.mocked(securityCases.searchCases).mockImplementation((async (_org: string, params: any) =>
      okResponse(
        params.select_all && params.priority
          ? { incidents: [incident()], total: 1, ids: ["inc-svc-deploy"], capped: false }
          : params.select_all
            ? { incidents: [], total: 3, ids: ["inc-svc-deploy", "inc-a", "inc-b"], capped: false }
            : { incidents: [incident(), noise], total: 3, capped: false },
      )) as never);
    const w = await mountView();
    selectPage(w);
    await settle();
    await w.find('[data-test="security-cases-selection-page-action"]').trigger("click");
    await settle();
    expect(securityCases.searchCases).toHaveBeenCalledWith(
      "default",
      expect.objectContaining({ priority: ["P1", "P2"], select_all: true }),
    );
    expect(w.find('[data-test="security-cases-selection-high-left-out"]').text()).toContain(
      "1 P1/P2 case was left out of the selection.",
    );
    await w.findComponent({ name: "SecurityCaseBulkBar" }).vm.$emit("priority", "P4");
    await settle();
    expect(securityCases.bulkUpdate).toHaveBeenLastCalledWith(
      "default",
      expect.objectContaining({ ids: ["inc-a", "inc-b"] }),
    );
  });

  it("keeps the cases that failed selected and says why", async () => {
    vi.mocked(securityCases.bulkUpdate).mockResolvedValue(
      okResponse({
        updated: ["inc-svc-deploy"],
        failed: [{ id: "inc-carol-mfa", error: "case is locked" }],
      }) as never,
    );
    const w = await mountView();
    selectPage(w);
    await settle();
    await w.findComponent({ name: "SecurityCaseBulkBar" }).vm.$emit("assign", "");
    await settle();
    expect(securityCases.bulkUpdate).toHaveBeenCalledWith("default", {
      ids: ["inc-svc-deploy", "inc-carol-mfa"],
      action: "assign",
      assigned_to: "",
    });
    expect(toastMock).toHaveBeenCalledWith({
      variant: "warning",
      message: "1 of 2 cases couldn't be updated: case is locked",
    });
    expect(w.find('[data-test="o2-table-selected-count"]').text()).toContain("1");
  });

  it("merges the selected cases into the one the analyst keeps", async () => {
    vi.mocked(securityCases.mergeCases).mockResolvedValue(okResponse(incident()) as never);
    const w = await mountView();
    selectPage(w);
    await settle();
    await w.find('[data-test="security-cases-bulk-merge"]').trigger("click");
    await settle();
    const dialog = w.findComponent({ name: "SecurityCaseMergeDialog" });
    expect(dialog.props("open")).toBe(true);
    expect(dialog.props("cases")).toEqual([
      expect.objectContaining({
        id: "inc-svc-deploy",
        title: "svc-deploy key used from 185.220.101.47",
        priority: "P1",
        alertCount: 4,
        createdAt: expect.any(Number),
      }),
      expect.objectContaining({
        id: "inc-carol-mfa",
        title: "carol@acme.io MFA reset after password spray",
        priority: "P2",
      }),
    ]);
    const listCalls = vi.mocked(securityCases.searchCases).mock.calls.length;
    await dialog.props("merge")("inc-svc-deploy", ["inc-carol-mfa"], "same key");
    await settle();
    expect(securityCases.mergeCases).toHaveBeenCalledWith("default", {
      target_id: "inc-svc-deploy",
      source_ids: ["inc-carol-mfa"],
      reason: "same key",
    });
    expect(toastMock).toHaveBeenCalledWith({
      variant: "success",
      message: "1 case merged into svc-deploy key used from 185.220.101.47",
    });
    expect(vi.mocked(securityCases.searchCases).mock.calls.length).toBeGreaterThan(listCalls);
  });

  it("reads selected cases no page showed before ranking the kept case", async () => {
    vi.mocked(securityCases.searchCases).mockImplementation((async (_org: string, params: any) =>
      okResponse(
        params.select_all && params.priority
          ? { incidents: [], total: 0, ids: [], capped: false }
          : params.select_all
            ? {
                incidents: [],
                total: 3,
                ids: ["inc-svc-deploy", "inc-carol-mfa", "inc-off-page"],
                capped: false,
              }
            : { incidents: [incident(), okta], total: 3, capped: false },
      )) as never);
    vi.mocked(incidentsService.get).mockImplementation(((_org: string, id: string) =>
      Promise.resolve(
        okResponse(
          id === "inc-off-page"
            ? { ...caseDetail(), id, severity: "P3", status: "open", title: "Off page" }
            : caseDetail(),
        ),
      )) as never);
    const w = await mountView();
    selectPage(w);
    await settle();
    await w.find('[data-test="security-cases-selection-page-action"]').trigger("click");
    await settle();
    await w.find('[data-test="security-cases-bulk-merge"]').trigger("click");
    await settle();
    expect(incidentsService.get).toHaveBeenCalledWith("default", "inc-off-page");
    const cases = w.findComponent({ name: "SecurityCaseMergeDialog" }).props("cases") as any[];
    expect(cases.find((c) => c.id === "inc-off-page")).toMatchObject({
      priority: "P3",
      status: "open",
      title: "Off page",
    });
  });

  it("reads no case for a merge over the limit", async () => {
    vi.mocked(securityCases.searchCases).mockImplementation((async (_org: string, params: any) =>
      okResponse(
        params.select_all && params.priority
          ? { incidents: [], total: 0, ids: [], capped: false }
          : params.select_all
            ? { incidents: [], total: 150, ids: ids(150), capped: false }
            : { incidents: [incident(), okta], total: 150, capped: false },
      )) as never);
    const w = await mountView();
    selectPage(w);
    await settle();
    await w.find('[data-test="security-cases-selection-page-action"]').trigger("click");
    await settle();
    vi.mocked(incidentsService.get).mockClear();
    await w.findComponent({ name: "SecurityCaseBulkBar" }).vm.$emit("merge");
    await settle();
    expect(incidentsService.get).not.toHaveBeenCalled();
    expect(w.findComponent({ name: "SecurityCaseMergeDialog" }).exists()).toBe(false);
  });

  it("offers no row selection to a reader without triage", async () => {
    readOnly();
    const w = await mountView();
    expect(w.find('[data-test="o2-table-select-all"]').exists()).toBe(false);
    expect(w.find('[data-test="o2-table-select-0"]').exists()).toBe(false);
  });

  it("suppresses similar alerts from a case for a detection author", async () => {
    vi.mocked(securityCases.searchCases).mockImplementation(
      listWithTotals([incident({ entity: "svc-deploy", entity_kind: "user" }), okta]) as never,
    );
    vi.mocked(securityCases.suppress).mockResolvedValue(okResponse({ suppressions: [] }) as never);
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    await openMenu(w);
    menuItem(w, "security-cases-drawer-suppress")!.vm.$emit("select", new Event("select"));
    await settle();
    const dialog = w.findComponent({ name: "SecurityCaseSuppressDialog" });
    expect(dialog.props("open")).toBe(true);
    expect(dialog.props("allowLong")).toBe(true);
    await dialog.props("suppress")({ duration: 60, reason: "Scanner", closeCase: true });
    await settle();
    expect(securityCases.suppress).toHaveBeenCalledWith("default", {
      case_id: "inc-svc-deploy",
      duration_minutes: 60,
      reason: "Scanner",
      close_case: true,
    });
    expect(toastMock).toHaveBeenCalledWith({
      variant: "success",
      message: "Similar alerts suppressed for 1 hour",
    });
  });

  it("lets a triage analyst suppress similar for up to 7 days, and close as benign with it", async () => {
    vi.mocked(securityCases.searchCases).mockImplementation(
      listWithTotals([incident({ entity: "svc-deploy", entity_kind: "user" }), okta]) as never,
    );
    triageOnly();
    vi.mocked(securityCases.suppress).mockResolvedValue(okResponse({ suppressions: [] }) as never);
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    await openMenu(w);
    expect(menuItem(w, "security-cases-drawer-suppress")).toBeDefined();
    menuItem(w, "security-cases-drawer-close-suppress")!.vm.$emit("select", new Event("select"));
    await settle();
    const dialog = w
      .findAllComponents({ name: "SecurityCaseCloseDialog" })
      .find((d) => d.props("open"))!;
    expect(dialog.props("suppressPreset")).toBe(true);
    await dialog.props("close")({
      verdict: "benign",
      reason: "Expected CI key rotation",
      suppressMinutes: 1440,
      includeHigh: false,
    });
    await settle();
    expect(securityCases.suppress).toHaveBeenCalledWith("default", {
      case_id: "inc-svc-deploy",
      duration_minutes: 1440,
      reason: "Expected CI key rotation",
      close_case: true,
    });
    expect(securityCases.close).not.toHaveBeenCalled();
  });

  it("offers a triage analyst suppressions of up to 7 days only", async () => {
    vi.mocked(securityCases.searchCases).mockImplementation(
      listWithTotals([incident({ entity: "svc-deploy", entity_kind: "user" }), okta]) as never,
    );
    triageOnly();
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    await openMenu(w);
    menuItem(w, "security-cases-drawer-suppress")!.vm.$emit("select", new Event("select"));
    await settle();
    expect(w.findComponent({ name: "SecurityCaseSuppressDialog" }).props("allowLong")).toBe(false);
  });

  it("hides suppress similar from a reader without triage", async () => {
    readOnly();
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    await openMenu(w);
    expect(menuItem(w, "security-cases-drawer-open-alerts")).toBeDefined();
    expect(menuItem(w, "security-cases-drawer-suppress")).toBeUndefined();
    expect(menuItem(w, "security-cases-drawer-close-suppress")).toBeUndefined();
  });

  it.each([
    ["a per-entity key", { security_user: "bob@acme.io" }],
    [
      "a roll-up's entity list",
      {
        security_entities: JSON.stringify([
          { kind: "user", value: "bob@acme.io" },
          { kind: "user", value: "bob@acme.io" },
        ]),
      },
    ],
  ])("names the case's detection and the entities of %s, never a case key", async (_, keyed) => {
    vi.mocked(incidentsService.get).mockResolvedValue(
      okResponse({
        ...caseDetail(),
        group_values: { security_detection: "alert-stop-logging", ...keyed },
      }) as never,
    );
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    const entities = w.find('[data-test="security-cases-drawer-entities"]').text();
    expect(entities).toContain(RULE_STOP_LOGGING.title);
    expect(entities.split("bob@acme.io")).toHaveLength(2);
    expect(entities).not.toMatch(/security_|\{/);
  });

  it("says a case whose entity list is at the server's cap may name more, and where every firing is", async () => {
    const ipsAtCap = Array.from({ length: 25 }, (_, i) => ({ kind: "ip", value: `10.0.0.${i}` }));
    vi.mocked(securityCases.searchCases).mockImplementation(
      listWithTotals([incident({ entities: ipsAtCap }), okta]) as never,
    );
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    expect(w.find('[data-test="security-cases-entity-inc-svc-deploy"]').text()).toContain("25+");
    const capped = w.find('[data-test="security-cases-drawer-entities-capped"]');
    expect(w.find('[data-test="security-cases-drawer-all-entities"]').text()).not.toContain("25+");
    await capped.find("button").trigger("click");
    await settle();
    expect(w.findComponent({ name: "SecurityRecordDrawer" }).props("tab")).toBe("alerts");
  });

  it.each([
    { firing: STOP_LOGGING, title: RULE_STOP_LOGGING.title },
    { firing: GONE, title: "SEC P2 Disposable Email Signup" },
    { firing: REPLACED, title: "AWS CloudTrail Logging Disabled aws cloudtrail" },
  ])("reads timeline firings as $title, with the server's count", async ({ firing, title }) => {
    const firedAt = nowMicros() - HOUR_US;
    vi.mocked(incidentsService.get).mockResolvedValue(
      okResponse(caseDetail([firing, CPU])) as never,
    );
    vi.mocked(incidentsService.getEvents).mockResolvedValue(
      okResponse({
        events: [
          {
            timestamp: firedAt + 1,
            type: "Alert",
            data: { ...firing, count: 3, first_at: firedAt, last_at: firedAt + 1 },
          },
          { timestamp: firedAt + 2, type: "Overflow", data: { ...firing, limit: 5 } },
          {
            timestamp: firedAt + 3,
            type: "AlertsAttached",
            data: { user_id: "a@b.c", alert_names: [firing.alert_name] },
          },
        ],
      }) as never,
    );
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    w.findComponent({ name: "SecurityRecordDrawer" }).vm.$emit("update:tab", "timeline");
    await flushPromises();
    const timeline = w.find('[data-test="security-cases-drawer-timeline"]').text();
    expect(timeline).not.toContain(firing.alert_name);
    expect(timeline).toContain(`${title} fired (3)`);
    expect(timeline).toContain(`Overflow: ${title} opened 5 cases`);
    expect(timeline.split(title)).toHaveLength(4);
    const items = w.findAllComponents({ name: "OTimelineItem" });
    expect(items).toHaveLength(3);
    // A roll-up is a warning about the case, not another firing.
    expect(items.map((i) => i.props("variant"))).toEqual(["destructive", "warning", "destructive"]);
  });

  it("scopes firing evidence to the case's events, not to an attached firing's own time", async () => {
    vi.mocked(securitySigma.evidence).mockResolvedValue(
      okResponse({ stream: "s", correlation: false, stored: false, groups: [] }) as never,
    );
    const spanOf = async (detail: Record<string, unknown>) => {
      vi.mocked(incidentsService.get).mockResolvedValue(okResponse(detail) as never);
      const w = await mountView("/security/cases?case=inc-svc-deploy");
      w.findComponent({ name: "SecurityRecordDrawer" }).vm.$emit("update:tab", "alerts");
      await settle();
      const span = w.findComponent({ name: "SecurityCaseFiringEvidence" }).props("caseSpan");
      wrapper?.unmount();
      wrapper = null;
      return span;
    };
    const scheduled = caseDetail([STOP_LOGGING]);
    expect(await spanOf(scheduled)).toEqual([scheduled.first_alert_at, scheduled.last_alert_at]);
    const fired = nowMicros() - HOUR_US;
    const attached = {
      ...scheduled,
      first_alert_at: fired,
      last_alert_at: fired,
      triggers: [{ ...STOP_LOGGING, alert_fired_at: fired }],
    };
    expect(await spanOf(attached)).toBeUndefined();
    const risk = {
      ...scheduled,
      triggers: [{ ...STOP_LOGGING, correlation_reason: "risk" }],
    };
    expect(await spanOf(risk), "a risk firing's events may predate the case").toBeUndefined();
  });

  it("shows each security firing's evidence rows in the drawer's Alerts tab", async () => {
    vi.mocked(securitySigma.evidence).mockResolvedValue(
      okResponse({
        stream: "aws_cloudtrail",
        correlation: false,
        stored: true,
        groups: [
          {
            values: {},
            first_seen: 1,
            last_seen: 2,
            event_count: 1,
            sql: "SELECT 1",
            rows: [{ _timestamp: 2, eventname: "StopLogging", src_ip: ATTACKER_IP }],
          },
        ],
      }) as never,
    );
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    w.findComponent({ name: "SecurityRecordDrawer" }).vm.$emit("update:tab", "alerts");
    await settle();
    const evidence = w.findAllComponents({ name: "SecurityCaseFiringEvidence" });
    expect(evidence).toHaveLength(1);
    expect(evidence[0].props("alertId")).toBe("alert-stop-logging");
    expect(w.find('[data-test="security-cases-drawer-evidence-0"]').text()).toContain(ATTACKER_IP);
  });

  it("names an unassigned case in the drawer's assignee picker instead of leaving it blank", async () => {
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    const picker = w.find('[data-test="security-cases-drawer-assignee"]');
    expect(picker.text()).toContain("Unassigned");
    expect(
      w
        .findAllComponents({ name: "OSelect" })
        .find((s) => s.attributes("data-test") === "security-cases-drawer-assignee")
        ?.props("modelValue"),
    ).toBeNull();
  });

  it("offers every Security assignee in the drawer's owner picker, by name", async () => {
    vi.mocked(securityCases.listAssignees).mockResolvedValue(
      okResponse([
        { email: "incident.responder@example.com", first_name: "Ira", last_name: "Responder" },
        { email: "soc.analyst@example.com", first_name: "", last_name: "" },
      ]) as never,
    );
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    expect(securityCases.listAssignees).toHaveBeenCalledWith("default");
    const options = w
      .findAllComponents({ name: "OSelect" })
      .find((s) => s.attributes("data-test") === "security-cases-drawer-assignee")
      ?.props("options") as Array<{ label: string; value: string | null }>;
    expect(options.map((o) => o.value)).toEqual([
      null,
      "incident.responder@example.com",
      "soc.analyst@example.com",
    ]);
    expect(options[1].label).toBe("Ira Responder");
  });

  it("lists the org's people only to a triager; a reader filters on the loaded cases' owners", async () => {
    const w = await mountView();
    expect(securityCases.listAssignees).toHaveBeenCalledWith("default");
    w.unmount();
    vi.mocked(securityCases.listAssignees).mockClear();
    readOnly();
    vi.mocked(securityCases.searchCases).mockImplementation(
      listWithTotals([incident({ assigned_to: "dave@acme.io" }), okta]) as never,
    );
    const reader = await mountView();
    expect(securityCases.listAssignees).not.toHaveBeenCalled();
    const filter = reader
      .findAllComponents({ name: "OSelect" })
      .find((s) => s.attributes("data-test") === "security-cases-filter-assignee");
    const values = (filter?.props("options") as any[]).map((o) => o.value);
    expect(values).toEqual(["me", "none", "dave@acme.io"]);
  });

  it("tells namesakes apart by email in the bulk assign menu", async () => {
    vi.mocked(securityCases.listAssignees).mockResolvedValue(
      okResponse([
        { email: "a@acme.io", first_name: "Sam", last_name: "Lee" },
        { email: "b@acme.io", first_name: "Sam", last_name: "Lee" },
      ]) as never,
    );
    const w = await mountView();
    selectPage(w);
    await settle();
    const menu = w.findComponent({ name: "SecurityCaseBulkBar" }).props("assignees") as any[];
    expect(menu.map((m) => [String(m.label), m.value])).toEqual([
      ["Unassigned", ""],
      ["Sam Lee (a@acme.io)", "a@acme.io"],
      ["Sam Lee (b@acme.io)", "b@acme.io"],
    ]);
  });

  describe("round 6", () => {
    const joinedAt = nowMicros() - 5 * 60_000_000;
    const updated = incident({
      id: "inc-sqli",
      severity: "P1",
      status: "acknowledged",
      assigned_to: "dave@acme.io",
      title: "2 detections on 185.220.101.47",
      entity: "185.220.101.47",
      entity_kind: "ip",
      last_detection_at: joinedAt,
    });
    const seenKey = () => `o2.security.caseSeen.default.${store.state.userInfo.email}`;

    it("shows only open and investigating cases by default, and Closed on request", async () => {
      const w = await mountView();
      expect(securityCases.searchCases).toHaveBeenCalledWith(
        "default",
        expect.objectContaining({ status: ["open", "acknowledged"], limit: 50 }),
      );
      w.findComponent('[data-test="security-cases-show-closed"]').vm.$emit(
        "update:modelValue",
        true,
      );
      await settle();
      const last = vi.mocked(securityCases.searchCases).mock.calls.at(-1)![1];
      expect(last.status).toBeUndefined();
      expect(router.currentRoute.value.query.status).toBe("all");
    });

    it("flags a case another detection joined since I last looked, first on the page", async () => {
      vi.mocked(securityCases.searchCases).mockImplementation(
        listWithTotals([incident(), okta, updated]) as never,
      );
      const w = await mountView();
      expect(w.find('[data-test="security-cases-updated-inc-sqli"]').exists()).toBe(true);
      expect(w.find('[data-test="security-cases-updated-inc-svc-deploy"]').exists()).toBe(false);
      const rows = w.findAll('[data-test="security-cases-table"] tbody tr');
      expect(rows[0].text()).toContain("2 detections on 185.220.101.47");
    });

    it("marks the case seen when its drawer opens, keeping the badge in the drawer", async () => {
      vi.mocked(securityCases.searchCases).mockImplementation(
        listWithTotals([incident(), updated]) as never,
      );
      const w = await mountView("/security/cases?case=inc-sqli");
      expect(w.find('[data-test="security-cases-drawer-updated"]').exists()).toBe(true);
      const stored = JSON.parse(localStorage.getItem(seenKey()) ?? "{}");
      expect(stored["inc-sqli"]).toBeGreaterThanOrEqual(joinedAt);
      expect(w.find('[data-test="security-cases-updated-inc-sqli"]').exists()).toBe(false);
    });

    it("lists only detections with cases in the filter, with their counts", async () => {
      vi.mocked(securityCases.searchCases).mockImplementation((async (org: string, params: any) => {
        const res = await listWithTotals()(org, params);
        return okResponse({
          ...res.data,
          detection_facets: [
            { alert_id: "alert-gcp", alert_name: "GCP_Key__gcp", title: "GCP key", count: 1 },
            { alert_id: "alert-stop-logging", alert_name: "x", title: "y", count: 3 },
          ],
        });
      }) as never);
      const w = await mountView();
      const options = w
        .findAllComponents({ name: "OSelect" })
        .find((c) => c.attributes("data-test") === "security-cases-filter-detection")!
        .props("options") as { label: string; value: string }[];
      expect(options.map((o) => o.value)).toEqual(["alert-stop-logging", "alert-gcp"]);
      expect(options[0].label).toMatch(/· 3 cases$/);
      expect(options[1].label).toBe("GCP key · 1 case");
    });

    it("offers no suppress similar on a case that names no entity, and says why", async () => {
      const w = await mountView("/security/cases?case=inc-svc-deploy");
      await openMenu(w);
      expect(menuItem(w, "security-cases-drawer-suppress")).toBeUndefined();
      expect(menuItem(w, "security-cases-drawer-suppress-unavailable")?.props("disabled")).toBe(
        true,
      );
      menuItem(w, "security-cases-drawer-close-suppress")!.vm.$emit("select", new Event("select"));
      await settle();
      const dialog = w
        .findAllComponents({ name: "SecurityCaseCloseDialog" })
        .find((d) => d.props("open"))!;
      expect(dialog.props("noEntity")).toBe(1);
    });

    it("lets a triage analyst read the active suppressions without ending them", async () => {
      triageOnly();
      vi.mocked(securityCases.listSuppressions).mockResolvedValue(
        okResponse({
          suppressions: [
            {
              id: "s1",
              alert_id: null,
              entity_kind: "ip",
              entity_value: "198.51.100.10",
              until: nowMicros() + HOUR_US,
              reason: "Office NAT",
              created_by: "dave@acme.io",
              created_at: nowMicros(),
            },
          ],
        }) as never,
      );
      const w = await mountView();
      await w.find('[data-test="security-cases-suppressions"]').trigger("click");
      await settle();
      expect(w.find('[data-test="security-suppression-s1"]').text()).toContain("198.51.100.10");
      expect(w.find('[data-test="security-suppression-end-s1"]').exists()).toBe(false);
    });
  });
});

describe("SecurityCases SOC metrics", () => {
  const span = (median: number | null, p90: number | null, count: number) => ({
    count,
    median_seconds: median,
    p90_seconds: p90,
    mean_seconds: median,
  });

  it("shows the server's median MTTA and MTTR over 7 days with p90 in the tooltip, and a dash without cases", async () => {
    vi.mocked(securityCases.stats).mockResolvedValue(
      okResponse({
        window: "7d",
        mtta: span(240, 3600, 3),
        mttr: span(null, null, 0),
        open: {},
        closed: {},
      }) as never,
    );
    const w = await mountView();
    expect(securityCases.stats).toHaveBeenCalledWith("default", "7d", false);
    const mtta = w.find('[data-test="security-cases-stat-mtta"]');
    expect(mtta.text()).toContain("MTTA");
    expect(mtta.text()).toContain("4 min");
    const tips = mtta
      .findAllComponents({ name: "OTooltip" })
      .map((tip) => String(tip.props("content") ?? ""));
    expect(tips.some((tip) => tip.includes("p90 1 h") && tip.includes("3 cases"))).toBe(true);
    const mttr = w.find('[data-test="security-cases-stat-mttr"]');
    expect(mttr.text()).toContain("—");
  });

  it("reads the metrics again on refresh, as another analyst may have closed cases", async () => {
    vi.mocked(securityCases.stats).mockResolvedValue(
      okResponse({ window: "7d", mtta: span(60, 60, 1), mttr: span(60, 60, 1) }) as never,
    );
    const w = await mountView();
    expect(securityCases.stats).toHaveBeenCalledTimes(1);
    await w.find('[data-test="security-cases-refresh"]').trigger("click");
    await flushPromises();
    expect(securityCases.stats).toHaveBeenCalledTimes(2);
  });

  it("marks every window's stats stale after a comment, the Detections 30 days included", async () => {
    const { queryClient } = await import("@/composables/query/queryClient");
    const { securityCaseKeys } = await import("@/services/securityCases.queries");
    vi.mocked(incidentsService.postComment).mockResolvedValue(okResponse({}) as never);
    queryClient.setQueryData(securityCaseKeys.stats("default", "30d", true), { window: "30d" });
    const w = await mountView("/security/cases?case=inc-svc-deploy");
    const calls = vi.mocked(securityCases.stats).mock.calls.length;
    w.findComponent({ name: "SecurityRecordDrawer" }).vm.$emit("update:tab", "timeline");
    await flushPromises();
    await w.find('[data-test="security-cases-drawer-comment-field"]').setValue("Looking");
    await w.find('[data-test="security-cases-drawer-post-comment"]').trigger("click");
    await flushPromises();
    expect(vi.mocked(securityCases.stats).mock.calls.length).toBe(calls + 1);
    const detections = queryClient.getQueryState(securityCaseKeys.stats("default", "30d", true));
    expect(detections?.isInvalidated).toBe(true);
  });
});

describe("SecurityCases SOC queue", () => {
  const queueFilters = (over: Record<string, unknown> = {}) => ({
    status: ["open"],
    priority: [],
    team: [],
    sla: [],
    assignee: null,
    sort: "activity",
    ...over,
  });
  const view = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    name: id,
    owner: "example@gmail.com",
    shared: false,
    builtin: id.startsWith("builtin:"),
    filters: queueFilters(),
    ...over,
  });
  const bar = (w: VueWrapper) => w.findComponent({ name: "SecurityCaseQueueBar" });

  beforeEach(() => {
    vi.mocked(securityCases.listTeams).mockResolvedValue(okResponse({ teams: [] }) as never);
    vi.mocked(securityCases.listViews).mockResolvedValue(okResponse({ views: [] }) as never);
  });

  it("asks for a handoff note before a bulk assign moves a case off another analyst", async () => {
    vi.mocked(securityCases.bulkUpdate).mockResolvedValue(
      okResponse({ updated: ["inc-svc-deploy", "inc-carol-mfa"], failed: [] }) as never,
    );
    const w = await mountView();
    selectPage(w);
    await settle();
    await w.findComponent({ name: "SecurityCaseBulkBar" }).vm.$emit("assign", "lee@acme.io");
    await settle();
    expect(securityCases.bulkUpdate).not.toHaveBeenCalled();
    const dialog = w.findComponent({ name: "SecurityCaseBulkHandoffDialog" });
    expect(dialog.props("open")).toBe(true);
    await expect(dialog.props("handOff")("Shift change")).resolves.toBe(true);
    await settle();
    expect(securityCases.bulkUpdate).toHaveBeenCalledWith("default", {
      ids: ["inc-svc-deploy", "inc-carol-mfa"],
      action: "assign",
      assigned_to: "lee@acme.io",
      reason: "Shift change",
    });
  });

  it("drops a pending bulk handoff when its selection is cleared", async () => {
    const w = await mountView();
    selectPage(w);
    await settle();
    const bulkBar = w.findComponent({ name: "SecurityCaseBulkBar" });
    await bulkBar.vm.$emit("assign", "lee@acme.io");
    await settle();
    expect(w.findComponent({ name: "SecurityCaseBulkHandoffDialog" }).props("open")).toBe(true);
    await bulkBar.vm.$emit("clear");
    await settle();
    expect(w.findComponent({ name: "SecurityCaseBulkHandoffDialog" }).props("open")).toBe(false);
  });

  it("keeps a selection within what one bulk request carries, so a handoff covers all of it", async () => {
    vi.mocked(securityCases.bulkUpdate).mockResolvedValue(
      okResponse({ updated: [], failed: [] }) as never,
    );
    const w = await mountView();
    w.findComponent({ name: "OTable" }).vm.$emit("update:selectedIds", ids(1002));
    await settle();
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "warning", message: expect.stringContaining("1000") }),
    );
    await w.findComponent({ name: "SecurityCaseBulkBar" }).vm.$emit("assign", "lee@acme.io");
    await settle();
    const dialog = w.findComponent({ name: "SecurityCaseBulkHandoffDialog" });
    expect(dialog.props("count")).toBe(1000);
    await dialog.props("handOff")("Shift change");
    await settle();
    expect(vi.mocked(securityCases.bulkUpdate).mock.calls[0][1].ids).toHaveLength(1000);
  });

  it("assigns unowned cases in bulk without asking for a note", async () => {
    vi.mocked(securityCases.searchCases).mockImplementation(listWithTotals([incident()]) as never);
    vi.mocked(securityCases.bulkUpdate).mockResolvedValue(
      okResponse({ updated: ["inc-svc-deploy"], failed: [] }) as never,
    );
    const w = await mountView();
    selectPage(w);
    await settle();
    await w.findComponent({ name: "SecurityCaseBulkBar" }).vm.$emit("assign", "lee@acme.io");
    await settle();
    expect(securityCases.bulkUpdate).toHaveBeenCalledWith("default", {
      ids: ["inc-svc-deploy"],
      action: "assign",
      assigned_to: "lee@acme.io",
    });
  });

  it("keeps the chosen view as the one on screen when another view has the same filters", async () => {
    vi.mocked(securityCases.listViews).mockResolvedValue(
      okResponse({ views: [view("first"), view("second")] }) as never,
    );
    const w = await mountView();
    bar(w).vm.$emit("apply", view("second"));
    await settle();
    expect(bar(w).props("activeId")).toBe("second");
  });

  it("forgets a picked view once its filters stop matching, so a shared match names none", async () => {
    vi.mocked(securityCases.listViews).mockResolvedValue(
      okResponse({ views: [view("first"), view("second")] }) as never,
    );
    const w = await mountView();
    bar(w).vm.$emit("apply", view("second"));
    await settle();
    expect(bar(w).props("activeId")).toBe("second");
    await router.push({ query: { org_identifier: "default", status: "resolved" } });
    await settle();
    await router.push({ query: { org_identifier: "default", status: "open" } });
    await settle();
    expect(bar(w).props("activeId") ?? null).toBeNull();
  });

  it("drops a deep link's search and entity text when a view is applied", async () => {
    const mine = view("builtin:my_open", {
      filters: queueFilters({ status: ["open", "acknowledged"], assignee: "me" }),
    });
    vi.mocked(securityCases.listViews).mockResolvedValue(okResponse({ views: [mine] }) as never);
    const w = await mountView("/security/cases?q=oldphrase&entity=oldhost");
    bar(w).vm.$emit("apply", mine);
    await settle();
    const query = router.currentRoute.value.query;
    expect(query.assignee).toBe("me");
    expect(query.q).toBeUndefined();
    expect(query.entity).toBeUndefined();
    expect(vi.mocked(securityCases.searchCases).mock.calls.at(-1)?.[1]).not.toHaveProperty("q");
  });

  it("keeps the team a handoff set on a case that is not on this page", async () => {
    const offPage = incident({ id: "inc-off-page", assigned_to: "dana@acme.io" });
    vi.mocked(incidentsService.get).mockResolvedValue(
      okResponse({ ...offPage, alerts: [], triggers: [] }) as never,
    );
    vi.mocked(securityCases.handoff).mockResolvedValue(
      okResponse({ ...offPage, team: "cloud", ack_moved: false }) as never,
    );
    const w = await mountView("/security/cases?case=inc-off-page");
    const dialog = w.findComponent({ name: "SecurityCaseHandoffDialog" });
    expect(dialog.props("current")).toEqual({ assigned_to: "dana@acme.io", team: null });
    await expect(dialog.props("handOff")({ team: "cloud", note: "Cloud owns it" })).resolves.toBe(
      true,
    );
    await settle();
    expect(w.findComponent({ name: "SecurityCaseHandoffDialog" }).props("current")).toEqual({
      assigned_to: "dana@acme.io",
      team: "cloud",
    });
  });

  it("shows a committed handoff's new owner when only its note failed", async () => {
    const owned = incident({ id: "inc-owned", assigned_to: "alice@acme.io" });
    vi.mocked(incidentsService.get).mockResolvedValue(
      okResponse({ ...owned, alerts: [], triggers: [] }) as never,
    );
    vi.mocked(securityCases.handoff).mockImplementation((async () => {
      vi.mocked(incidentsService.get).mockResolvedValue(
        okResponse({ ...owned, assigned_to: "lee@acme.io", alerts: [], triggers: [] }) as never,
      );
      throw { response: { status: 500, data: { message: "its note was not saved" } } };
    }) as never);
    const w = await mountView("/security/cases?case=inc-owned");
    const dialog = () => w.findComponent({ name: "SecurityCaseHandoffDialog" });
    await expect(
      dialog().props("handOff")({ assigned_to: "lee@acme.io", note: "Shift change" }),
    ).resolves.toBe(false);
    await settle();
    expect(dialog().props("current")).toMatchObject({ assigned_to: "lee@acme.io" });
  });

  it("tells of a handoff on a quick return while the first visit's read is still out", async () => {
    const key = "security.cases.handoffSeen.default.example@gmail.com";
    localStorage.setItem(key, String(Date.now() - 10 * 60_000));
    const handed = incident({
      id: "inc-handed",
      assigned_to: "example@gmail.com",
      handed_off_at: (Date.now() - 5_000) * 1000,
    });
    let releaseFirst: (value: unknown) => void = () => {};
    let mine = 0;
    vi.mocked(securityCases.searchCases).mockImplementation((async (org: string, params: any) => {
      if (params.assignee !== "me" || params.limit !== 100) return listWithTotals()(org, params);
      mine += 1;
      if (mine === 1) return new Promise((resolve) => (releaseFirst = resolve));
      return okResponse({ incidents: [handed], total: 1, capped: false });
    }) as never);
    await mountView();
    wrapper?.unmount();
    wrapper = null;
    await mountView();
    releaseFirst(okResponse({ incidents: [], total: 0, capped: false }));
    await settle();
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "info", message: "1 case was handed to you" }),
    );
  });

  it("tells of a handoff the refreshed read finds, not what cached rows said", async () => {
    const { queryClient } = await import("@/composables/query/queryClient");
    const { securityCaseKeys } = await import("@/services/securityCases.queries");
    const myParams = { assignee: "me", status: ["open", "acknowledged"], limit: 100 };
    const seenAt = Date.now() - 10 * 60_000;
    localStorage.setItem("security.cases.handoffSeen.default.example@gmail.com", String(seenAt));
    queryClient.setQueryData(
      securityCaseKeys.search("default", myParams as never),
      { incidents: [], total: 0, capped: false },
      { updatedAt: Date.now() - 5 * 60_000 },
    );
    const handed = incident({
      id: "inc-handed",
      assigned_to: "example@gmail.com",
      handed_off_at: (Date.now() - 5_000) * 1000,
    });
    vi.mocked(securityCases.searchCases).mockImplementation((async (org: string, params: any) =>
      params.assignee === "me" && params.limit === 100
        ? okResponse({ incidents: [handed], total: 1, capped: false })
        : listWithTotals()(org, params)) as never);
    const before = Date.now();
    await mountView();
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "info", message: "1 case was handed to you" }),
    );
    const stored = Number(
      localStorage.getItem("security.cases.handoffSeen.default.example@gmail.com"),
    );
    expect(stored).toBeGreaterThan(seenAt);
    expect(stored).toBeLessThanOrEqual(before + 1_000);
  });
});
