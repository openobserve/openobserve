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
import streamService from "@/services/stream";
import { invalidateSiemDetections } from "@/composables/security/useSiemDetections";
import { ROOT_RULE_ID, rootRule, stopLoggingRule } from "./__fixtures__/sigmaFixtures";
import {
  RULE_ACCESS_KEY,
  RULE_STOP_LOGGING,
  alertListResponse,
  authorOnly,
  grantAll,
  makeSecurityRouter,
  schemaStreamsResponse,
  siemAlert,
  triageOnly,
} from "./__fixtures__/securityFixtures";

vi.mock("@/services/securitySigma", async () =>
  (await import("@/views/Security/__fixtures__/sigmaFixtures")).mockSigmaService(),
);
vi.mock("@/services/securitySources.queries", async () =>
  (await import("./__fixtures__/securityFixtures")).sourceQueriesModule(),
);
vi.mock("@/services/alerts", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/alerts")>());
});
vi.mock("@/services/stream", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/stream")>());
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

import SecurityContent from "./SecurityContent.vue";

let wrapper: VueWrapper | null = null;
let router: Router;

const mountView = async (start = "/security/content") => {
  router = await makeSecurityRouter(start);
  wrapper = mount(SecurityContent, { global: { provide: { store }, plugins: [store, router] } });
  await flushPromises();
  return wrapper;
};

const search = async (w: VueWrapper, text: string) => {
  await w.find('[data-test="security-content-search-rules"] input').setValue(text);
  await flushPromises();
};

const ruleRow = (w: VueWrapper, title: string) =>
  w
    .findAll('[data-test="security-content-rules-table"] tr')
    .find((tr) => tr.text().includes(title));

beforeEach(() => {
  grantAll();
  invalidateSiemDetections();
  vi.mocked(alertsService.listByFolderId).mockResolvedValue(alertListResponse() as never);
  vi.mocked(streamService.nameList).mockResolvedValue(schemaStreamsResponse() as never);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityContent", () => {
  it("marks the two seed detections installed and the CloudTrail rules as matching our data", async () => {
    const w = await mountView();
    expect(streamService.nameList).toHaveBeenCalledWith("default", "logs", true);
    expect(w.find('[data-test="security-content-stat-installed"]').text()).toContain("2");
    await search(w, "CloudTrail Logging");
    const row = ruleRow(w, RULE_STOP_LOGGING.title);
    expect(row?.text()).toContain("Installed");
    expect(row?.text()).toContain("T1562.008");
    expect(row?.text()).toContain("1 stream");
  });

  it("ORs two picked rule chips", async () => {
    const w = await mountView();
    const count = (key: string) =>
      Number(w.find(`[data-test="security-content-stat-${key}"]`).text().match(/\d+/)?.[0]);
    await w.get('[data-test="security-content-stat-installed"]').trigger("click");
    await w.get('[data-test="security-content-stat-ready"]').trigger("click");
    await flushPromises();
    const rules = (w.vm as any).filteredRules;
    expect(rules.length).toBe(count("installed") + count("ready"));
    expect(rules.some((r: any) => r.installed)).toBe(true);
    expect(rules.some((r: any) => !r.installed)).toBe(true);
  });

  it("offers a not-yet-installed CloudTrail rule as ready to install", async () => {
    const w = await mountView();
    await search(w, "Root Account");
    const row = ruleRow(w, "AWS Root Account Activity");
    expect(row?.text()).toContain("Ready to install");
    expect(ruleRow(w, RULE_ACCESS_KEY.title)).toBeUndefined();
  });

  it("opens a rule and routes Install to Detections on the one stream it runs on", async () => {
    const w = await mountView();
    await search(w, "Root Account");
    await ruleRow(w, "AWS Root Account Activity")!.trigger("click");
    await flushPromises();
    expect(w.find('[data-test="security-content-rule-drawer"]').text()).toContain(
      "AWS Root Account Activity",
    );
    const push = vi.spyOn(router, "push");
    await w.find('[data-test="security-content-rule-install"]').trigger("click");
    expect(push).toHaveBeenCalledWith({
      path: "/security/detections",
      query: {
        org_identifier: "default",
        sigma_id: "2b1a2a3d-6b41-4e58-91f0-31b7e4b8b7a1",
        stream: "aws_cloudtrail",
        source: "aws_cloudtrail",
      },
    });
  });

  it("binds rules by the stream's stored source type, not by its column names", async () => {
    const { storedSourceTypes } = await import("./__fixtures__/securityFixtures");
    storedSourceTypes.set("aws_cloudtrail", "linux_auth");
    onTestFinished(() => storedSourceTypes.clear());
    const w = await mountView();
    await search(w, "Root Account");
    expect(ruleRow(w, "AWS Root Account Activity")?.text()).not.toContain("Ready to install");
  });

  it("lists data source types with the streams classified into them", async () => {
    const w = await mountView("/security/content?tab=sources");
    const table = w.find('[data-test="security-content-sources-table"]');
    expect(table.exists()).toBe(true);
    const cloudtrail = table.findAll("tr").find((tr) => tr.text().includes("AWS CloudTrail"));
    expect(cloudtrail?.text()).toContain("Amazon Web Services");
  });
});

describe("SecurityContent opened from the command palette", () => {
  it("follows the tab a pick puts in the URL while the page stays open", async () => {
    const w = await mountView();
    expect(w.find('[data-test="security-content-sources-table"]').exists()).toBe(false);
    await router.push({ query: { tab: "sources" } });
    await flushPromises();
    expect(w.find('[data-test="security-content-sources-table"]').exists()).toBe(true);
    await router.push({ query: {} });
    await flushPromises();
    expect(w.find('[data-test="security-content-sources-table"]').exists()).toBe(false);
  });
});

describe("SecurityContent authoring access", () => {
  const openRootRule = async () => {
    const w = await mountView();
    await search(w, "Root Account");
    await ruleRow(w, "AWS Root Account Activity")!.trigger("click");
    await flushPromises();
    await w
      .find('[data-test="security-content-rule-drawer-tab-streams"]')
      .trigger("mousedown", { button: 0 });
    await flushPromises();
    return w;
  };

  it("lets a triage-only analyst browse a rule and open it in Events but not install it", async () => {
    triageOnly();
    const w = await openRootRule();
    const install = w.find('[data-test="security-content-rule-install"]');
    expect(install.attributes("disabled")).toBeDefined();
    expect(
      w.find('[data-test="security-content-rule-stream-install-aws_cloudtrail"]').exists(),
    ).toBe(false);
    expect(
      w.find('[data-test="security-content-rule-stream-events-aws_cloudtrail"]').exists(),
    ).toBe(true);
    const push = vi.spyOn(router, "push");
    await install.trigger("click");
    expect(push).not.toHaveBeenCalled();
  });

  it("lets an author install a rule", async () => {
    authorOnly();
    const w = await openRootRule();
    expect(
      w.find('[data-test="security-content-rule-install"]').attributes("disabled"),
    ).toBeUndefined();
    expect(
      w.find('[data-test="security-content-rule-stream-install-aws_cloudtrail"]').exists(),
    ).toBe(true);
  });
});

describe("SecurityContent rules not runnable yet", () => {
  const SEEN_KEY = "oo_sec_runnable_seen_default";

  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  /** The compile answer with the root rule refused on CloudTrail for a missing column. */
  const refuseRootRule = async () => {
    const sigma = (await import("@/services/securitySigma")).default;
    const { compileFixture, rootRule } =
      await import("@/views/Security/__fixtures__/sigmaFixtures");
    vi.spyOn(sigma, "compile").mockImplementation(async (_org, body) => {
      const res = compileFixture(body);
      res.applicable = res.applicable.map((a) =>
        a.key === rootRule.key
          ? {
              key: a.key,
              compiled: {
                ...a.compiled,
                runnable: false,
                where: "",
                reason: "No column userIdentity",
              },
            }
          : a,
      );
      return { data: res } as never;
    });
    return rootRule;
  };

  it("selects every runnable rule and offers one bulk install for them", async () => {
    const w = await mountView();
    const ready = w.find('[data-test="security-content-stat-ready"]').text().match(/\d+/)?.[0];
    expect(Number(ready)).toBeGreaterThan(0);
    await w.find('[data-test="security-content-select-runnable"]').trigger("click");
    await flushPromises();
    await w.find('[data-test="security-content-install-selected"]').trigger("click");
    await flushPromises();
    const targets = document.querySelectorAll('[data-test="security-content-bulk-targets"] li');
    expect(targets.length).toBe(Number(ready));
    expect(document.body.textContent).toContain(`Install ${ready} detection`);
  });

  it("drops selected rules a search hides, so the bulk install offers only the ones shown", async () => {
    const w = await mountView();
    await w.find('[data-test="security-content-select-runnable"]').trigger("click");
    await flushPromises();
    const table = w.findComponent('[data-test="security-content-rules-table"]');
    const picked = table.props("selectedIds") as string[];
    expect(picked.length).toBeGreaterThan(1);
    const titleOf = new Map(
      (table.props("data") as { id: string; title: string }[]).map((r) => [r.id, r.title]),
    );
    await search(w, titleOf.get(picked[0])!);
    const visible = (table.props("data") as { id: string }[]).map((r) => r.id);
    expect(visible.length).toBeLessThan(picked.length);
    const kept = picked.filter((id) => visible.includes(id));
    const hidden = picked.filter((id) => !visible.includes(id));
    expect(table.props("selectedIds")).toEqual(kept);
    await w.find('[data-test="security-content-install-selected"]').trigger("click");
    await flushPromises();
    const targets = [
      ...document.querySelectorAll('[data-test="security-content-bulk-targets"] li'),
    ].map((li) => li.textContent ?? "");
    for (const id of kept) expect(targets.some((t) => t.includes(titleOf.get(id)!))).toBe(true);
    for (const id of hidden) expect(targets.some((t) => t.includes(titleOf.get(id)!))).toBe(false);
    expect(document.body.textContent).toContain(`Install ${kept.length} detection`);
  });

  it("keeps the selected ready rules while a refresh reloads the installed state", async () => {
    const w = await mountView();
    await w.get('[data-test="security-content-stat-ready"]').trigger("click");
    await flushPromises();
    await w.find('[data-test="security-content-select-runnable"]').trigger("click");
    await flushPromises();
    const table = w.findComponent('[data-test="security-content-rules-table"]');
    const picked = table.props("selectedIds") as string[];
    expect(picked.length).toBeGreaterThan(0);
    let finish: (value: unknown) => void = () => {};
    vi.mocked(alertsService.listByFolderId).mockReturnValue(
      new Promise((resolve) => (finish = resolve)) as never,
    );
    await w.find('[data-test="security-content-refresh"]').trigger("click");
    await flushPromises();
    expect(table.props("data")).toEqual([]);
    expect(table.props("selectedIds")).toEqual(picked);
    finish(alertListResponse());
    await flushPromises();
    expect((table.props("data") as { id: string }[]).map((r) => r.id)).toEqual(picked);
    expect(table.props("selectedIds")).toEqual(picked);
  });

  it("drops a selected ready rule a refresh finds installed, so the bulk install skips it", async () => {
    const w = await mountView();
    await w.get('[data-test="security-content-stat-ready"]').trigger("click");
    await flushPromises();
    await w.find('[data-test="security-content-select-runnable"]').trigger("click");
    await flushPromises();
    const table = w.findComponent('[data-test="security-content-rules-table"]');
    const picked = table.props("selectedIds") as string[];
    expect(picked).toContain(ROOT_RULE_ID);
    const installed = alertListResponse();
    installed.data.list.push(
      siemAlert(
        {
          id: ROOT_RULE_ID,
          title: rootRule.title,
          level: "high",
          techniques: "T1078.004",
          tactics: "privilege_escalation",
          stream: "aws_cloudtrail",
          sourceType: "aws_cloudtrail",
          logsource: "product=aws service=cloudtrail",
        },
        "alert-root",
      ),
    );
    vi.mocked(alertsService.listByFolderId).mockResolvedValue(installed as never);
    await w.find('[data-test="security-content-refresh"]').trigger("click");
    await flushPromises();
    const kept = picked.filter((id) => id !== ROOT_RULE_ID);
    expect(table.props("selectedIds")).toEqual(kept);
    await w.find('[data-test="security-content-install-selected"]').trigger("click");
    await flushPromises();
    const targets = [
      ...document.querySelectorAll('[data-test="security-content-bulk-targets"] li'),
    ].map((li) => li.getAttribute("data-test"));
    expect(targets.some((t) => t?.includes(ROOT_RULE_ID))).toBe(false);
    expect(targets.length).toBe(kept.length);
  });

  it("drops a rule a refresh finds installed from the bulk install while the streams are still pending", async () => {
    const w = await mountView();
    await w.get('[data-test="security-content-stat-ready"]').trigger("click");
    await flushPromises();
    await w.find('[data-test="security-content-select-runnable"]').trigger("click");
    await flushPromises();
    const table = w.findComponent('[data-test="security-content-rules-table"]');
    const picked = table.props("selectedIds") as string[];
    expect(picked).toContain(ROOT_RULE_ID);
    const installed = alertListResponse();
    installed.data.list.push(
      siemAlert(
        {
          id: ROOT_RULE_ID,
          title: rootRule.title,
          level: "high",
          techniques: "T1078.004",
          tactics: "privilege_escalation",
          stream: "aws_cloudtrail",
          sourceType: "aws_cloudtrail",
          logsource: "product=aws service=cloudtrail",
        },
        "alert-root",
      ),
    );
    let finishStreams: (value: unknown) => void = () => {};
    vi.mocked(streamService.nameList).mockReturnValue(
      new Promise((resolve) => (finishStreams = resolve)) as never,
    );
    vi.mocked(alertsService.listByFolderId).mockResolvedValue(installed as never);
    await w.find('[data-test="security-content-refresh"]').trigger("click");
    await flushPromises();
    await w.find('[data-test="security-content-install-selected"]').trigger("click");
    await flushPromises();
    const targets = [
      ...document.querySelectorAll('[data-test="security-content-bulk-targets"] li'),
    ].map((li) => li.getAttribute("data-test"));
    expect(targets.some((t) => t?.includes(ROOT_RULE_ID))).toBe(false);
    expect(targets.length).toBe(picked.length - 1);
    finishStreams(schemaStreamsResponse());
    await flushPromises();
    expect(table.props("selectedIds")).toEqual(picked.filter((id) => id !== ROOT_RULE_ID));
  });

  it("keeps the selection when a search edit during a pending refresh is undone before it settles", async () => {
    const w = await mountView();
    await w.find('[data-test="security-content-select-runnable"]').trigger("click");
    await flushPromises();
    const table = w.findComponent('[data-test="security-content-rules-table"]');
    const picked = table.props("selectedIds") as string[];
    expect(picked.length).toBeGreaterThan(1);
    const title = (table.props("data") as { id: string; title: string }[]).find(
      (r) => r.id === picked[0],
    )!.title;
    let finish: (value: unknown) => void = () => {};
    vi.mocked(alertsService.listByFolderId).mockReturnValue(
      new Promise((resolve) => (finish = resolve)) as never,
    );
    await w.find('[data-test="security-content-refresh"]').trigger("click");
    await flushPromises();
    await search(w, title);
    await search(w, "");
    finish(alertListResponse());
    await flushPromises();
    expect(table.props("selectedIds")).toEqual(picked);
  });

  it("offers a rule installed on one stream for its second stream, and only that one", async () => {
    const streams = schemaStreamsResponse();
    streams.data.list.push({ ...streams.data.list[0], name: "aws_cloudtrail_eu" });
    vi.mocked(streamService.nameList).mockResolvedValue(streams as never);
    const w = await mountView();
    await w.find('[data-test="security-content-select-runnable"]').trigger("click");
    await flushPromises();
    await w.find('[data-test="security-content-install-selected"]').trigger("click");
    await flushPromises();
    const keys = [
      ...document.querySelectorAll('[data-test="security-content-bulk-targets"] li'),
    ].map((li) => li.getAttribute("data-test"));
    const target = (stream: string) =>
      `security-content-bulk-target-${stopLoggingRule.key}/${stream}`;
    expect(keys).toContain(target("aws_cloudtrail_eu"));
    expect(keys).not.toContain(target("aws_cloudtrail"));
  });

  it("shows a rule installed on one of two streams as ready on the other, not only installed", async () => {
    const streams = schemaStreamsResponse();
    streams.data.list.push({ ...streams.data.list[0], name: "aws_cloudtrail_eu" });
    vi.mocked(streamService.nameList).mockResolvedValue(streams as never);
    const w = await mountView();
    const row = ruleRow(w, stopLoggingRule.title);
    expect(row?.find(`[data-test="security-content-partial-${stopLoggingRule.key}"]`).text()).toBe(
      "Ready to install on 1 more stream",
    );
    await w.find('[data-test="security-content-stat-ready"]').trigger("click");
    await flushPromises();
    expect(ruleRow(w, stopLoggingRule.title)).toBeDefined();
  });

  const installRunnable = async (w: VueWrapper) => {
    const commonService = (await import("@/services/common")).default;
    const { DETECTIONS_FOLDER_NAME } = await import("@/utils/security/detectionFolder");
    vi.spyOn(commonService, "list_Folders").mockResolvedValue({
      data: { list: [{ name: DETECTIONS_FOLDER_NAME, folderId: "f1" }] },
    } as never);
    await w.find('[data-test="security-content-select-runnable"]').trigger("click");
    await flushPromises();
    await w.find('[data-test="security-content-install-selected"]').trigger("click");
    await flushPromises();
  };
  const clickPrimary = async () => {
    (document.querySelector('[data-test="security-content-bulk-primary"]') as HTMLElement).click();
    await flushPromises();
  };

  it("learns from current data first by default, then suggests the allowlists to set", async () => {
    vi.mocked(alertsService.create_by_alert_id).mockResolvedValue({ data: {} } as never);
    const w = await mountView();
    await installRunnable(w);
    expect(
      document
        .querySelector('[data-test="security-content-bulk-learn"] button[role="checkbox"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true");
    await clickPrimary();
    await vi.waitFor(() =>
      expect(
        document.querySelector('[data-test="security-content-bulk-onboarding"]'),
      ).not.toBeNull(),
    );
    const [, payload] = vi.mocked(alertsService.create_by_alert_id).mock.calls[0];
    expect((payload as any).context_attributes.siem_learn_first_run).toBe("true");
    expect(document.body.textContent).toContain("Set these allowlists first");
  });

  it("reports a bulk install that created nothing as a failure, not a success", async () => {
    vi.mocked(alertsService.create_by_alert_id).mockRejectedValue(new Error("boom") as never);
    const w = await mountView();
    await installRunnable(w);
    await clickPrimary();
    await vi.waitFor(() =>
      expect(
        document.querySelector('[data-test="security-content-bulk-none-installed"]')?.textContent,
      ).toContain("No detection was installed"),
    );
    expect(document.querySelector('[data-test="security-content-bulk-onboarding"]')).toBeNull();
  });

  it("never counts more rules ready to install than rules matching your sources", async () => {
    const w = await mountView();
    const num = (key: string) =>
      Number(w.find(`[data-test="security-content-stat-${key}"]`).text().match(/\d+/)?.[0]);
    expect(num("ready")).toBeGreaterThan(0);
    expect(num("ready")).toBeLessThanOrEqual(num("applies"));
    expect(w.find('[data-test="security-content-stat-applies"]').text()).toContain(
      "Match your sources",
    );
  });

  describe("an install a closed tab left unfinished", () => {
    const RECORD_KEY = `o2.security.bulkInstall.default.${store.state.userInfo.email}`;
    const record = (ruleKey: string) =>
      JSON.stringify({
        settings: { period: 30, frequency: 10, silence: 60, destinations: [], folderId: "f1" },
        pending: [{ ruleKey, stream: "aws_cloudtrail", sourceType: "aws_cloudtrail" }],
        savedAt: Date.now() * 1000,
      });
    afterEach(() => localStorage.clear());

    it("is offered again, and Discard forgets it", async () => {
      localStorage.setItem(RECORD_KEY, record(ROOT_RULE_ID));
      const w = await mountView();
      const banner = w.find('[data-test="security-content-bulk-resume"]');
      expect(banner.text()).toContain("1 detection install did not finish");
      await w.find('[data-test="security-content-bulk-discard"]').trigger("click");
      await flushPromises();
      expect(w.find('[data-test="security-content-bulk-resume"]').exists()).toBe(false);
      expect(localStorage.getItem(RECORD_KEY)).toBeNull();
    });

    it("runs only the pending installs on Resume and clears the record once they settle", async () => {
      localStorage.setItem(RECORD_KEY, record(ROOT_RULE_ID));
      vi.mocked(alertsService.create_by_alert_id).mockResolvedValue({ data: {} } as never);
      const w = await mountView();
      await w.find('[data-test="security-content-bulk-resume-run"]').trigger("click");
      await flushPromises();
      await vi.waitFor(() =>
        expect(
          document.querySelector('[data-test="security-content-bulk-summary"]')?.textContent,
        ).toContain("of 1"),
      );
      await vi.waitFor(() => expect(localStorage.getItem(RECORD_KEY)).toBeNull());
      expect(
        document.querySelectorAll('[data-test^="security-content-bulk-result-"]'),
      ).toHaveLength(1);
    });

    it("is not offered to a triage-only analyst", async () => {
      localStorage.setItem(RECORD_KEY, record(ROOT_RULE_ID));
      triageOnly();
      const w = await mountView();
      expect(w.find('[data-test="security-content-bulk-resume"]').exists()).toBe(false);
    });
  });

  it("offers no bulk selection to a triage-only analyst", async () => {
    triageOnly();
    const w = await mountView();
    expect(w.find('[data-test="security-content-select-runnable"]').exists()).toBe(false);
  });

  it("shows a rule that applies but cannot run yet, with the server's reason", async () => {
    const rootRule = await refuseRootRule();
    const w = await mountView();
    await search(w, "Root Account");
    const mark = w.find(`[data-test="security-content-not-runnable-${rootRule.key}"]`);
    expect(mark.text()).toContain("Not runnable yet");
    expect(mark.findComponent({ name: "OTooltip" }).props("content")).toBe(
      "No column userIdentity",
    );
    expect(ruleRow(w, "AWS Root Account Activity")?.text()).not.toContain("Ready to install");
  });

  it("records what each stream can run on a first visit without announcing anything new", async () => {
    const w = await mountView();
    expect(w.find('[data-test="security-content-new-rules-aws_cloudtrail"]').exists()).toBe(false);
    const seen = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}");
    expect(seen.aws_cloudtrail).toContain("2b1a2a3d-6b41-4e58-91f0-31b7e4b8b7a1");
  });

  it("counts rules that became runnable on a stream since the last visit and lists them on review", async () => {
    localStorage.setItem(SEEN_KEY, JSON.stringify({ aws_cloudtrail: [] }));
    const w = await mountView();
    const notice = w.find('[data-test="security-content-new-rules-aws_cloudtrail"]');
    // The two seed CloudTrail rules are already installed, so only the root rule is new.
    expect(notice.text()).toContain("1 new rule can now run on aws_cloudtrail");
    await w.find('[data-test="security-content-new-rules-aws_cloudtrail-action"]').trigger("click");
    await flushPromises();
    expect(ruleRow(w, "AWS Root Account Activity")).toBeDefined();
    expect(ruleRow(w, RULE_STOP_LOGGING.title)).toBeUndefined();
    expect(w.find('[data-test="security-content-reviewing-new"]').text()).toContain(
      "Showing 1 rule that can now run on aws_cloudtrail",
    );
    expect(w.find('[data-test="security-content-new-rules-aws_cloudtrail"]').exists()).toBe(false);
    expect(JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}").aws_cloudtrail).toContain(
      "2b1a2a3d-6b41-4e58-91f0-31b7e4b8b7a1",
    );
  });

  it("does not count a rule that still cannot run", async () => {
    await refuseRootRule();
    localStorage.setItem(SEEN_KEY, JSON.stringify({ aws_cloudtrail: [] }));
    const w = await mountView();
    expect(w.find('[data-test="security-content-new-rules-aws_cloudtrail"]').exists()).toBe(false);
  });
  it("locks the lists when the stream list is refused, instead of a raw 403 bar", async () => {
    vi.mocked(streamService.nameList).mockRejectedValue({
      response: { status: 403, data: { code: 403, message: "Unauthorized Access" } },
      message: "Request failed with status code 403",
      config: { method: "get", url: "/api/default/streams" },
    } as never);
    const w = await mountView();
    const lock = w.find('[data-test="security-content-access-lock"]');
    expect(lock.exists()).toBe(true);
    expect(lock.text()).toContain("You can't view streams");
    expect(w.find('[data-test="security-content-streams-error"]').exists()).toBe(false);
    expect(w.text()).not.toContain("Request failed with status code 403");
    expect(w.find('[data-test="security-content-rules-table"]').exists()).toBe(false);
  });

  it("locks the lists when the detection list is refused, since every row would read as not installed", async () => {
    invalidateSiemDetections();
    vi.mocked(alertsService.listByFolderId).mockRejectedValue({
      response: { status: 403, data: { code: 403, message: "Unauthorized Access" } },
      config: { method: "get", url: "/api/v2/default/alerts" },
    } as never);
    const w = await mountView();
    expect(w.find('[data-test="security-content-access-lock"]').text()).toContain("alerts");
  });
});
