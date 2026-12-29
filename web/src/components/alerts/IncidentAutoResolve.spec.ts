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
import type { AxiosResponse } from "axios";
import i18n from "@/locales";
import router from "@/test/unit/helpers/router";
import store from "@/test/unit/helpers/store";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { autoresolveSummary } from "@/test/unit/helpers/alertAutoResolve";
import { queryClient } from "@/composables/query/queryClient";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";

vi.mock("@/aws-exports", async (importOriginal) => {
  const actual = (await importOriginal<{ default: Record<string, unknown> }>()).default;
  return { default: { ...actual, isEnterprise: "true" } };
});

vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      getIncident: vi.fn(),
      runSaved: vi.fn(),
      startRun: vi.fn(),
      getSummary: vi.fn(),
    },
  });
});

vi.mock("@/services/ai_toolsets", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { list: vi.fn() } });
});

import autoresolve from "@/services/autoresolve";
import aiToolsets from "@/services/ai_toolsets";
import IncidentAutoResolve from "./IncidentAutoResolve.vue";
import AlertAutoResolvePicker from "./AlertAutoResolvePicker.vue";

const service = vi.mocked(autoresolve);
const t = i18n.global.t;

const LIVE_RUN = {
  run_id: "run-1",
  state: "investigating",
  live: true,
  autoresolve_id: "af-1",
  name: "Roll back checkout",
  goal: "Find why checkout fails",
  trigger: { kind: "alert", label: "Started by the alert Checkout 5xx" },
  created_at_us: 1,
  ended_at_us: null,
};
const RELATED = [
  {
    id: "af-1",
    name: "Roll back checkout",
    goal: "Roll back the last deploy",
    trigger_kind: "incident",
    alert_id: "a1",
    alert_name: "Checkout 5xx",
    alert_hidden: false,
    connections: [{ id: "c1", name: "GitHub" }],
  },
  {
    id: "af-2",
    name: "Restart payments",
    goal: "Restart the payment pods",
    trigger_kind: "alert",
    alert_id: "a2",
    alert_name: "Payments down",
    alert_hidden: false,
    connections: [],
  },
];

const incident = (overrides: Record<string, unknown> = {}) =>
  axiosReply({
    incident_id: "inc-1",
    run: null,
    related: RELATED,
    suggested_goal: null,
    ...overrides,
  });

const sel = (id: string) => `[data-test="incident-autoresolve-${id}"]`;

let wrapper: VueWrapper | undefined;
let push: ReturnType<typeof vi.spyOn>;

const mountSection = async () => {
  wrapper = mount(IncidentAutoResolve, {
    props: { orgId: "default", incidentId: "inc-1" },
    global: { plugins: [i18n, store, router], provide: { store } },
  });
  await flushPromises();
  return wrapper;
};

/** What the new-run box reads once it opens: the summary and one MCP. */
const mockComposerReads = () => {
  service.getSummary.mockResolvedValue(axiosReply(autoresolveSummary()));
  vi.mocked(aiToolsets.list).mockResolvedValue(
    axiosReply({ toolsets: [{ id: "c1", name: "GitHub" }] }),
  );
};

const runPage = (id: string) => ({
  name: "autoresolveRun",
  params: { id },
  query: { org_identifier: "default" },
});

beforeEach(() => {
  store.state.zoConfig.autoresolve_enabled = true;
  push = vi.spyOn(router, "push").mockResolvedValue(undefined);
});

afterEach(() => {
  wrapper?.unmount();
  delete store.state.zoConfig.autoresolve_enabled;
  queryClient.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("IncidentAutoResolve", () => {
  it("shows the incident's live run and locks every start, naming that run", async () => {
    service.getIncident.mockResolvedValue(incident({ run: LIVE_RUN }));
    const w = await mountSection();

    expect(service.getIncident).toHaveBeenCalledWith("default", "inc-1");
    const run = w.find(sel("run"));
    expect(run.text()).toContain(t("autoresolve.state.investigating"));
    expect(run.text()).toContain("Roll back checkout");
    expect(run.text()).toContain("Find why checkout fails");
    expect(w.find(sel("live")).text()).toBe(t("autoresolve.incident.liveRun"));

    expect(w.find(sel("run-af-1")).attributes("disabled")).toBeDefined();
    expect(w.find(sel("run-af-2")).attributes("disabled")).toBeDefined();
    expect(w.find(sel("new-run")).attributes("disabled")).toBeDefined();
    const locked = t("autoresolve.incident.runLocked", { run: "Roll back checkout" });
    const tooltips = w.findAllComponents(OTooltip).filter((c) => c.props("content") === locked);
    expect(tooltips).toHaveLength(3);
    expect(tooltips.every((c) => c.props("disabled") === false)).toBe(true);

    await w.find(sel("open-run")).trigger("click");
    expect(push).toHaveBeenCalledWith(runPage("run-1"));
  });

  it("labels a run that waits for the incident's analysis, and it is the live run", async () => {
    service.getIncident.mockResolvedValue(
      incident({ run: { ...LIVE_RUN, state: "waiting_analysis" } }),
    );
    const w = await mountSection();

    expect(w.find(sel("run")).text()).toContain("Waits for the incident analysis");
    expect(w.find(sel("new-run")).attributes("disabled")).toBeDefined();
  });

  it("Run starts the saved AutoResolve for this incident and opens its run", async () => {
    service.getIncident.mockResolvedValue(incident());
    service.runSaved.mockResolvedValue(axiosReply({ run_id: "run-9" }));
    const w = await mountSection();

    const kinds = w.findAll(sel("related-kind")).map((k) => k.text());
    expect(kinds).toEqual([
      t("autoresolve.incident.suggestedFor", { alert: "Checkout 5xx" }),
      t("autoresolve.incident.startsOn", { alert: "Payments down" }),
    ]);
    expect(w.find(sel("run-af-2")).attributes("disabled")).toBeUndefined();

    await w.find(sel("run-af-2")).trigger("click");
    await flushPromises();
    expect(service.runSaved).toHaveBeenCalledWith("default", "af-2", { incident_id: "inc-1" });
    expect(push).toHaveBeenCalledWith(runPage("run-9"));
  });

  it("a saved AutoResolve of an alert the person cannot see says so and has no Run", async () => {
    const unseen = { ...RELATED[1], id: "af-3", alert_id: "a3", alert_name: null };
    service.getIncident.mockResolvedValue(
      incident({ related: [RELATED[0], { ...unseen, alert_hidden: true }] }),
    );
    const w = await mountSection();

    expect(w.findAll(sel("related-kind")).map((k) => k.text())).toEqual([
      "Suggested for incidents from Checkout 5xx",
      "Starts on an alert you cannot see",
    ]);
    expect(w.find(sel("run-af-1")).exists()).toBe(true);
    expect(w.find(sel("run-af-3")).exists()).toBe(false);
  });

  it("a 409 says the server's sentence and reads the incident again", async () => {
    const message = "This incident already has a live run: Roll back checkout.";
    service.getIncident
      .mockResolvedValueOnce(incident())
      .mockResolvedValue(incident({ run: LIVE_RUN }));
    service.runSaved.mockRejectedValue({ response: { status: 409, data: { code: 409, message } } });
    const w = await mountSection();

    await w.find(sel("run-af-2")).trigger("click");
    await flushPromises();

    expect(w.find(sel("error")).text()).toBe(message);
    expect(service.getIncident).toHaveBeenCalledTimes(2);
    expect(w.find(sel("live")).exists()).toBe(true);
    expect(w.find(sel("run-af-2")).attributes("disabled")).toBeDefined();
    expect(push).not.toHaveBeenCalled();
  });

  it("New run opens the goal box with the RCA's probable cause and starts the incident's run", async () => {
    const suggested = "The 10:02 deploy of checkout broke its database pool";
    service.getIncident.mockResolvedValue(incident({ suggested_goal: suggested }));
    service.getSummary.mockResolvedValue(
      axiosReply({
        connections: [],
        region: "local",
        triggers_fire_here: true,
        slack_approval_available: true,
        max_connections: 20,
      }),
    );
    vi.mocked(aiToolsets.list).mockResolvedValue(
      axiosReply({ toolsets: [{ id: "c1", name: "GitHub" }] }),
    );
    service.startRun.mockResolvedValue(axiosReply({ run_id: "run-7" }));
    const w = await mountSection();
    expect(aiToolsets.list).not.toHaveBeenCalled();

    await w.find(sel("new-run")).trigger("click");
    await flushPromises();
    const input = w.find('[data-test="autoresolve-goal-box-input"] textarea');
    expect((input.element as HTMLTextAreaElement).value).toBe(suggested);

    const start = w.find('[data-test="autoresolve-goal-box-start"]');
    expect(start.text()).toBe("Start");
    await start.trigger("click");
    await flushPromises();
    expect(service.createSaved).not.toHaveBeenCalled();
    expect(service.startRun).toHaveBeenCalledWith("default", {
      goal: suggested,
      connection_ids: ["c1"],
      incident_id: "inc-1",
    });
    expect(push).toHaveBeenCalledWith(runPage("run-7"));
  });

  it.each([
    [true, "This run starts from the incident's analysis."],
    [false, "No finished analysis yet. This run will investigate on its own."],
  ])(
    "the new-run box says what the run starts from when prior_analysis is %s",
    async (prior, line) => {
      service.getIncident.mockResolvedValue(incident({ prior_analysis: prior }));
      mockComposerReads();
      const w = await mountSection();
      expect(w.find(sel("analysis")).exists()).toBe(false);

      await w.find(sel("new-run")).trigger("click");
      await flushPromises();

      expect(w.find(sel("analysis")).text()).toBe(line);
      expect(w.find('[data-test="autoresolve-goal-box-start"]').text()).toBe("Start");
    },
  );

  it("the page's request opens the new-run box, also when it comes before the incident is read", async () => {
    const read = Promise.withResolvers<AxiosResponse<never>>();
    service.getIncident.mockReturnValue(read.promise);
    mockComposerReads();
    const w = await mountSection();

    await w.setProps({ compose: true });
    expect(w.find(sel("composer")).exists()).toBe(false);
    expect(w.emitted("composed")).toBeUndefined();
    read.resolve(incident({ suggested_goal: "Roll back checkout" }));
    await flushPromises();

    const input = w.find('[data-test="autoresolve-goal-box-input"] textarea');
    expect((input.element as HTMLTextAreaElement).value).toBe("Roll back checkout");
    expect(w.emitted("composed")).toHaveLength(1);

    await w.find('[data-test="autoresolve-goal-box-cancel"]').trigger("click");
    await w.setProps({ compose: false });
    await w.setProps({ compose: true });
    await flushPromises();
    expect(w.find(sel("composer")).exists()).toBe(true);
  });

  it("a section that mounts while the page's request is pending opens the new-run box", async () => {
    service.getIncident.mockResolvedValue(incident());
    mockComposerReads();
    wrapper = mount(IncidentAutoResolve, {
      props: { orgId: "default", incidentId: "inc-1", compose: true },
      global: { plugins: [i18n, store, router], provide: { store } },
    });
    await flushPromises();

    expect(wrapper.find(sel("composer")).exists()).toBe(true);
    expect(wrapper.emitted("composed")).toHaveLength(1);
  });

  it("the page's request does nothing while the incident's run is live", async () => {
    service.getIncident.mockResolvedValue(incident({ run: LIVE_RUN }));
    const w = await mountSection();

    await w.setProps({ compose: true });
    await flushPromises();

    expect(w.find(sel("composer")).exists()).toBe(false);
    expect(w.emitted("composed")).toHaveLength(1);
    expect(aiToolsets.list).not.toHaveBeenCalled();
  });

  it("with no run and nothing saved for its alerts, says so and offers a new run", async () => {
    service.getIncident.mockResolvedValue(incident({ related: [] }));
    const w = await mountSection();

    expect(w.find(sel("empty")).text()).toBe(t("autoresolve.incident.empty"));
    expect(w.find(sel("run")).exists()).toBe(false);
    expect(w.find(sel("related")).exists()).toBe(false);
    expect(w.find(sel("new-run")).attributes("disabled")).toBeUndefined();
  });
});

const DETECTION = { id: "det-1", name: "Path Traversal Probing" };
const CASE_IP = "203.0.113.7";
const MCP = { id: "c1", name: "edge-firewall" };
const MCP_2 = { id: "c2", name: "openobserve" };
const SUMMARY = {
  connections: [
    { ...MCP, can_approve: true },
    { ...MCP_2, can_approve: true },
    { id: "c3", name: "ticketing", can_approve: false },
  ],
  region: "local",
  triggers_fire_here: true,
  slack_approval_available: false,
  has_slack_channel: false,
  max_connections: 20,
};
const RUNNER = {
  ...RELATED[1],
  id: "af-9",
  name: "Block probing sources",
  alert_id: DETECTION.id,
  alert_name: DETECTION.name,
};
const DETECTION_2 = { id: "det-2", name: "Web Shell Upload" };
const CASE_RUN = {
  run_id: "run-c1",
  state: "investigating",
  live: true,
  name: RUNNER.name,
  goal: "Block this case's IP",
  trigger: {
    kind: "alert",
    label: "Started by the alert Path_Traversal_Probing__web_access",
    alert_id: DETECTION.id,
  },
  created_at_us: 1,
  ended_at_us: null,
  approval_deadline_us: null,
  can_approve: false,
  entities: [],
  pending_entities: [],
  folds: 0,
};
const savedOn = (enabled: boolean | ((alertId: string) => boolean), alerts = [DETECTION]) => ({
  id: RUNNER.id,
  name: RUNNER.name,
  goal: "Block this case's IP",
  connections: [MCP],
  triggers: alerts.map((alert) => {
    const on = typeof enabled === "boolean" ? enabled : enabled(alert.id);
    return {
      id: `tr-${alert.id}`,
      kind: "alert",
      alert_id: alert.id,
      alert_name: alert.name,
      alert_enabled: true,
      alert_hidden: false,
      enabled: on,
      approved_by: "root@example.com",
      approved_at_us: 1,
      paused_by: on ? null : "root@example.com",
      paused_at_us: on ? null : 2,
    };
  }),
  created_by: "root@example.com",
  created_at_us: 1,
  updated_at_us: 1,
  from_run_id: null,
  triggers_fire_here: true,
  approvers: [],
});

const cs = (id: string) => `[data-test="case-autoresolve-${id}"]`;
const click = async (w: VueWrapper, selector: string) => {
  await w.find(selector).trigger("click");
  await flushPromises();
};
const checkbox = (w: VueWrapper, id: string) => w.find(`${cs(`composer-${id}`)} [role="checkbox"]`);
const goalOf = (w: VueWrapper) =>
  (w.find(`${cs("composer-goal")} textarea`).element as HTMLTextAreaElement).value;
const caseText = (leaf: string, named: Record<string, unknown> = {}) =>
  t(`autoresolve.response.case.${leaf}`, named);

interface CaseRow {
  name: string;
  view?: Record<string, unknown>;
  props?: Record<string, unknown>;
  attached?: unknown[];
  /** Runs after the default replies, before the mount. */
  before?: () => void;
  check: (w: VueWrapper) => Promise<void>;
}

const serveSaved = (attached: unknown[] = []) =>
  service.getSaved.mockImplementation(async (_org, id) =>
    axiosReply(attached.find((s) => (s as { id: string }).id === id)),
  );

const CASE_ROWS: CaseRow[] = [
  {
    name: "Set up opens the composer filled in from the case and every MCP it can approve",
    view: { suggested_goal: `Block ${CASE_IP} on edge-firewall.` },
    check: async (w) => {
      expect(w.find(sel("note")).text()).toBe(caseText("noteDetection"));
      expect(w.find(sel("new-run")).exists()).toBe(false);
      await click(w, cs("set-up"));
      expect(goalOf(w)).toBe("Block this case's IP on edge-firewall.");
      const name = w.find(`${cs("composer-name")} input`).element as HTMLInputElement;
      expect(name.value).toBe(DETECTION.name);
      expect(checkbox(w, "this-case").attributes("aria-checked")).toBe("true");
      expect(checkbox(w, `detection-${DETECTION.id}`).attributes("aria-checked")).toBe("true");
      expect(w.find(cs("composer-submit")).text()).toBe(caseText("composer.createAndRun"));
      expect(w.findAll(cs("composer-connection-chip")).map((c) => c.text())).toEqual([
        MCP.name,
        MCP_2.name,
      ]);
    },
  },
  {
    name: "Create and run attaches it to the detection, then runs it on this case",
    check: async (w) => {
      await click(w, cs("set-up"));
      const goal = goalOf(w);
      await click(w, cs("composer-submit"));
      expect(service.createSaved).toHaveBeenCalledWith("default", {
        name: DETECTION.name,
        goal,
        connection_ids: [MCP.id, MCP_2.id],
        triggers: [{ alert_id: DETECTION.id, kind: "alert" }],
        from_run_id: null,
      });
      expect(service.runSaved).toHaveBeenCalledWith("default", "af-new", { incident_id: "case-1" });
      expect(service.startRun).not.toHaveBeenCalled();
      expect(w.find(cs("composer")).exists()).toBe(false);
    },
  },
  {
    name: "Leaving every new case unchecked keeps the MCPs and runs it once, saving nothing",
    check: async (w) => {
      await click(w, cs("set-up"));
      await click(w, `${cs(`composer-detection-${DETECTION.id}`)} [role="checkbox"]`);
      expect(w.find(cs("composer-submit")).text()).toBe(caseText("composer.runOnce"));
      expect(w.findAll(cs("composer-connection-chip"))).toHaveLength(2);
      expect(w.find(cs("composer-submit")).attributes("disabled")).toBeUndefined();
      const goal = goalOf(w);
      await click(w, cs("composer-submit"));
      expect(service.startRun).toHaveBeenCalledWith("default", {
        goal,
        connection_ids: [MCP.id, MCP_2.id],
        incident_id: "case-1",
      });
      expect(service.createSaved).not.toHaveBeenCalled();
    },
  },
  {
    name: "Use a saved one attaches to the first checked detection, or with none runs once here",
    props: { detections: [DETECTION, DETECTION_2, { id: "det-3", name: "Directory Listing" }] },
    before: () => service.listSaved.mockResolvedValue(axiosReply({ autoresolve: [savedOn(true)] })),
    check: async (w) => {
      const untick = (id: string) =>
        click(w, `${cs(`composer-detection-${id}`)} [role="checkbox"]`);
      await click(w, cs("set-up"));
      await untick(DETECTION.id);
      await click(w, cs("composer-use-saved"));
      const picker = w.findComponent(AlertAutoResolvePicker);
      expect(picker.props("alert")).toMatchObject({ id: DETECTION_2.id });
      picker.vm.$emit("cancel");
      await flushPromises();
      await untick(DETECTION_2.id);
      await untick("det-3");
      await w.find(cs("composer-use-saved")).trigger("keydown", { key: "Enter" });
      await flushPromises();
      document.querySelector<HTMLElement>(cs(`composer-saved-${RUNNER.id}`))?.click();
      await flushPromises();
      expect(service.runSaved).toHaveBeenCalledWith("default", RUNNER.id, {
        incident_id: "case-1",
      });
      expect(w.findComponent(AlertAutoResolvePicker).exists()).toBe(false);
    },
  },
  {
    name: "A detection's AutoResolve shows as its card, and Run again runs it on this case",
    view: { related: [RUNNER] },
    attached: [savedOn(true)],
    check: async (w) => {
      expect(w.find(cs(`attached-${DETECTION.id}`)).text()).toContain(DETECTION.name);
      expect(w.find(cs("set-up")).exists()).toBe(false);
      expect(w.find(sel("related")).exists()).toBe(false);
      expect(w.find(cs("paused-note")).exists()).toBe(false);
      await click(w, cs("run-again"));
      expect(service.runSaved).toHaveBeenCalledWith("default", RUNNER.id, {
        incident_id: "case-1",
      });
      await click(w, cs("run-other"));
      expect(goalOf(w)).toBe("");
      expect(checkbox(w, `detection-${DETECTION.id}`).attributes("disabled")).toBeDefined();
    },
  },
  {
    name: "Several detections: one card per AutoResolve naming each, and Set up for the rest while live",
    view: { related: [RUNNER], run: LIVE_RUN, runs: [CASE_RUN] },
    props: {
      detections: [
        DETECTION,
        DETECTION_2,
        { id: "det-3", name: "Directory Listing" },
        { id: "det-4", name: "Admin Panel Scan" },
      ],
    },
    attached: [savedOn(true, [DETECTION, DETECTION_2])],
    before: () => service.openAutoResolveLiveStream.mockReturnValue(new Promise(() => {})),
    check: async (w) => {
      expect(w.find('[data-test="autoresolve-live-run"]').text()).toContain(DETECTION.name);
      const card = w.find(cs(`attached-${DETECTION.id}`));
      expect(card.text()).toContain(DETECTION.name);
      expect(card.text()).toContain(DETECTION_2.name);
      expect(w.find(cs(`attached-${DETECTION_2.id}`)).exists()).toBe(false);
      expect(w.findAll(cs("run-again"))).toHaveLength(1);
      expect(w.find(cs("run-wait")).exists()).toBe(true);
      await click(w, `${cs("free-det-4")} ${cs("free-set-up")}`);
      expect(goalOf(w)).toContain("Admin Panel Scan");
      expect(checkbox(w, "detection-det-4").attributes("aria-checked")).toBe("true");
      expect(checkbox(w, "detection-det-3").attributes("aria-checked")).toBe("false");
      await click(w, cs("composer-use-saved"));
      expect(w.findComponent(AlertAutoResolvePicker).props("alert")).toMatchObject({
        id: "det-4",
      });
      expect(checkbox(w, `detection-${DETECTION_2.id}`).attributes("disabled")).toBeDefined();
    },
  },
  {
    name: "An AutoResolve the case names by a hidden detection still cards the readable one",
    view: { related: [{ ...RUNNER, alert_id: "det-x", alert_name: null, alert_hidden: true }] },
    props: { detections: [DETECTION, { id: "det-x", name: "Hidden", unavailable: true }] },
    attached: [savedOn(true, [DETECTION, { id: "det-x", name: "Hidden" }])],
    check: async (w) => {
      expect(w.find(cs(`attached-${DETECTION.id}`)).exists()).toBe(true);
      expect(w.find(cs("set-up")).exists()).toBe(false);
      expect(w.findAll(cs("detection")).map((r) => r.text())).toEqual([
        `Hidden${caseText("detectionHidden")}`,
      ]);
    },
  },
  {
    name: "Unread AutoResolve links leave no free Set up until Retry reads them",
    view: { related: [RUNNER] },
    props: { detections: [DETECTION, DETECTION_2] },
    attached: [savedOn(true, [DETECTION, DETECTION_2])],
    before: () =>
      service.getSaved.mockRejectedValue({ response: { status: 500, data: { message: "Down" } } }),
    check: async (w) => {
      expect(w.find(cs("links-failed")).exists()).toBe(true);
      expect(w.find(cs("free-set-up")).attributes("disabled")).toBeDefined();
      await click(w, cs("run-other"));
      expect(checkbox(w, `detection-${DETECTION_2.id}`).attributes("disabled")).toBeDefined();
      await click(w, cs("composer-cancel"));
      serveSaved([savedOn(true, [DETECTION, DETECTION_2])]);
      await click(w, cs("links-retry"));
      expect(w.find(cs(`attached-${DETECTION.id}`)).text()).toContain(DETECTION_2.name);
      expect(w.find(cs("free")).exists()).toBe(false);
      expect(w.find(cs("links-failed")).exists()).toBe(false);
    },
  },
  {
    name: "A card whose links can't be read claims no running state and offers Retry",
    view: { related: [RUNNER] },
    attached: [savedOn(false)],
    before: () =>
      service.getSaved.mockRejectedValue({ response: { status: 500, data: { message: "Down" } } }),
    check: async (w) => {
      expect(w.find(cs("links-failed")).exists()).toBe(true);
      expect(w.find(cs("card-unread")).exists()).toBe(true);
      expect(w.find(cs("card-runs-on")).exists()).toBe(false);
      serveSaved([savedOn(false)]);
      await click(w, cs("links-retry"));
      expect(w.find(cs("links-failed")).exists()).toBe(false);
      expect(w.find(cs("paused-tag")).exists()).toBe(true);
    },
  },
  {
    name: "A card whose detections are partly paused names them and resumes only those",
    view: { related: [RUNNER] },
    props: { detections: [DETECTION, DETECTION_2] },
    attached: [savedOn((id) => id === DETECTION.id, [DETECTION, DETECTION_2])],
    check: async (w) => {
      service.setSavedTriggerEnabled.mockResolvedValue(
        axiosReply(savedOn(true, [DETECTION, DETECTION_2])),
      );
      expect(w.find(cs("card-runs-on")).text()).not.toContain(DETECTION_2.name);
      expect(w.find(cs("card-partly-paused")).text()).toContain(DETECTION_2.name);
      expect(w.find(cs("paused-tag")).exists()).toBe(false);
      await click(w, cs("card-resume"));
      expect(service.setSavedTriggerEnabled).toHaveBeenCalledTimes(1);
      expect(service.setSavedTriggerEnabled).toHaveBeenCalledWith(
        "default",
        RUNNER.id,
        `tr-${DETECTION_2.id}`,
        true,
      );
    },
  },
  {
    name: "A paused one says new cases don't start it and offers Resume",
    view: { related: [RUNNER] },
    attached: [savedOn(false)],
    check: async (w) => {
      expect(w.find(cs("paused-tag")).text()).toBe(caseText("pausedTag"));
      expect(w.find(`${cs("card-switch")} [role="switch"]`).attributes("aria-checked")).toBe(
        "false",
      );
      expect(w.find(cs("paused-note")).text()).toBe(caseText("pausedNote"));
      expect(w.find(cs("set-up")).exists()).toBe(false);
      expect(w.find('[data-test="alert-autoresolve-add"]').exists()).toBe(false);
    },
  },
  {
    name: "A deleted, unreadable or unsupported detection gets its reason and Run once, no Set up",
    view: { related: [{ ...RUNNER, alert_name: null }] },
    attached: [
      {
        ...savedOn(true),
        triggers: [
          ...savedOn(true).triggers,
          { ...savedOn(true).triggers[0], id: "tr-det-4", alert_id: "det-4", alert_name: null },
        ],
      },
    ],
    props: {
      detections: [
        { ...DETECTION, gone: true },
        { ...DETECTION_2, unavailable: true },
        { id: "det-3", name: "Login Burst", unsupported: true },
        { id: "det-4", name: "Old Probe", unavailable: true },
      ],
    },
    check: async (w) => {
      expect(w.find(cs("set-up")).exists()).toBe(false);
      expect(w.findAll(cs("detection")).map((r) => r.text())).toEqual([
        `${DETECTION.name}${caseText("detectionGone")}`,
        `Web Shell Upload${caseText("detectionHidden")}`,
        `Login Burst${caseText("detectionUnsupported")}`,
        `Old Probe${caseText("detectionGone")}`,
      ]);
      expect(w.find(sel("note")).text()).toBe(caseText("note"));
      expect(w.find(cs("run-once")).attributes("disabled")).toBeUndefined();
      expect(w.find(sel("related-kind")).text()).toBe(caseText("relatedDeleted"));
    },
  },
  {
    name: "Without author rights Set up is disabled with the reason, and Run once stays",
    props: { canSetUp: false },
    check: async (w) => {
      expect(w.find(cs("set-up")).attributes("disabled")).toBeDefined();
      expect(w.find(cs("needs-author")).text()).toBe(caseText("needsAuthor"));
      await click(w, cs("run-once"));
      expect(checkbox(w, `detection-${DETECTION.id}`).attributes("disabled")).toBeDefined();
      expect(w.find(cs("composer-submit")).text()).toBe(caseText("composer.runOnce"));
    },
  },
  {
    name: "A case with no detection offers only this case",
    props: { detections: [] },
    check: async (w) => {
      expect(w.find(sel("empty")).text()).toContain(caseText("noDetectionTitle"));
      await click(w, cs("run-once"));
      expect(w.find(cs("composer-no-detection")).exists()).toBe(true);
      expect(w.findAll('[data-test^="case-autoresolve-composer-detection-"]')).toHaveLength(0);
      expect(checkbox(w, "this-case").attributes("aria-checked")).toBe("true");
    },
  },
  {
    name: "A failed save keeps every input and its Retry saves again",
    check: async (w) => {
      service.createSaved.mockRejectedValue({
        response: { status: 500, data: { code: 500, message: "Database is down." } },
      });
      await click(w, cs("set-up"));
      await w.find(`${cs("composer-goal")} textarea`).setValue("Block the source IP");
      await click(w, cs("composer-submit"));
      expect(w.find(cs("composer-save-error")).text()).toContain("Database is down.");
      expect(goalOf(w)).toBe("Block the source IP");
      expect(checkbox(w, `detection-${DETECTION.id}`).attributes("aria-checked")).toBe("true");
      expect(service.runSaved).not.toHaveBeenCalled();
      await click(w, cs("composer-retry"));
      expect(service.createSaved).toHaveBeenCalledTimes(2);
    },
  },
  {
    name: "Switching to an already loaded case closes the composer and its draft",
    check: async (w) => {
      const show = async (incidentId: string, detection: typeof DETECTION) => {
        await w.setProps({ incidentId, detections: [detection] });
        await flushPromises();
      };
      await show("case-2", DETECTION_2);
      await show("case-1", DETECTION);
      await click(w, cs("set-up"));
      expect(w.find(cs("composer")).exists()).toBe(true);
      await show("case-2", DETECTION_2);
      expect(w.find(cs("composer")).exists()).toBe(false);
    },
  },
  {
    name: "A picked saved one attaches to every checked detection, Retry the rest, then runs here",
    props: { detections: [DETECTION, DETECTION_2] },
    before: () => {
      const linked = axiosReply(savedOn(true, [DETECTION, DETECTION_2]));
      service.addSavedTrigger
        .mockResolvedValueOnce(linked)
        .mockRejectedValueOnce({
          response: { status: 500, data: { code: 500, message: "Database is down." } },
        })
        .mockResolvedValueOnce(linked);
    },
    check: async (w) => {
      await click(w, cs("set-up"));
      await click(w, cs("composer-use-saved"));
      w.findComponent(AlertAutoResolvePicker).vm.$emit("attach", savedOn(true), null);
      await flushPromises();
      expect(w.find(cs("composer-save-error")).text()).toContain("Database is down.");
      expect(service.runSaved).not.toHaveBeenCalled();
      await click(w, cs("composer-retry"));
      expect(service.addSavedTrigger.mock.calls.map((c) => c[2].alert_id)).toEqual([
        DETECTION.id,
        DETECTION_2.id,
        DETECTION_2.id,
      ]);
      expect(service.runSaved).toHaveBeenCalledWith("default", RUNNER.id, {
        incident_id: "case-1",
      });
    },
  },
  ...[
    ["2001:db8::1", "Investigate abcd:2001:db8::1", "Investigate abcd:2001:db8::1"],
    ["10.0.0.1", "Block 10.0.0.10 now", "Block 10.0.0.10 now"],
    ["2001:db8::1", "Investigate 2001:db8::1.", "Investigate this case's IP."],
  ].map(([ip, goal, want]): CaseRow => ({
    name: `Prefill ${goal}`,
    view: { suggested_goal: goal },
    props: { entities: [{ kind: "ip", value: ip }] },
    check: async (w) => {
      await click(w, cs("set-up"));
      expect(goalOf(w)).toBe(want);
    },
  })),
];

describe("IncidentAutoResolve on a case", () => {
  it.each(CASE_ROWS)("$name", async (row) => {
    service.getIncident.mockResolvedValue(incident({ related: [], ...row.view }));
    service.getSummary.mockResolvedValue(axiosReply(SUMMARY));
    service.listSaved.mockImplementation(async (_org, filter) =>
      axiosReply({ autoresolve: filter?.alertId ? (row.attached ?? []) : [] }),
    );
    serveSaved(row.attached);
    service.createSaved.mockResolvedValue(axiosReply({ ...savedOn(true), id: "af-new" }));
    service.runSaved.mockResolvedValue(axiosReply({ run_id: "run-9" }));
    service.startRun.mockResolvedValue(axiosReply({ run_id: "run-8" }));
    row.before?.();
    wrapper = mount(IncidentAutoResolve, {
      props: {
        orgId: "default",
        incidentId: "case-1",
        record: "case",
        entities: [{ kind: "ip", value: CASE_IP }],
        detections: [DETECTION],
        canSetUp: true,
        ...row.props,
      },
      global: { plugins: [i18n, store, router], provide: { store } },
    });
    await flushPromises();
    await row.check(wrapper);
  });
});
