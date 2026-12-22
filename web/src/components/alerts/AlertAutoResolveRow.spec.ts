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

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { dropdownStubs } from "@/test/unit/helpers/dropdownStubs";
import {
  autoresolveRefusal,
  autoresolveRunRow,
  autoresolveSummary,
  makeAutoResolveRouter,
  overlayStubs,
} from "@/test/unit/helpers/alertAutoResolve";
import { queryClient } from "@/composables/query/queryClient";
import { relativeTimeText } from "@/lib/core/Table/cells/relativeTime";

// vi.mock is hoisted above the imports, so its factory has to load the helper itself.
vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { getSummary: vi.fn() } });
});

import autoresolve, {
  type AutoResolveRunQuery,
  type AutoResolveRunRow,
  type AutoResolveSaved,
  type AutoResolveSummary,
} from "@/services/autoresolve";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";
import type { AlertAutoResolveTarget } from "@/utils/autoresolve/alertAutoResolve";
import AlertAutoResolveRow from "./AlertAutoResolveRow.vue";

const service = vi.mocked(autoresolve);
const router = makeAutoResolveRouter();

const ALERT: AlertAutoResolveTarget = { id: "a-5xx", name: "Gateway 5xx", creates_incident: false };
const HERE = autoresolveSavedTrigger({ id: "t-here" });
const ELSEWHERE = autoresolveSavedTrigger({
  id: "t-p99",
  alert_id: "a-p99",
  alert_name: "Latency p99",
});
const SAVED = autoresolveSaved({ triggers: [HERE] });

const sel = (name: string) => `[data-test="alert-autoresolve-row-${name}"]`;

let wrapper: VueWrapper | undefined;

const mountRow = async (
  options: {
    saved?: AutoResolveSaved;
    alert?: AlertAutoResolveTarget;
    canAct?: boolean;
    hideRuns?: boolean;
    summary?: Partial<AutoResolveSummary>;
    /** The rows, or what the server answers for one query. */
    runs?: AutoResolveRunRow[] | ((query: AutoResolveRunQuery) => AutoResolveRunRow[]);
  } = {},
) => {
  const runs = options.runs ?? [];
  service.getSummary.mockResolvedValue(axiosReply(autoresolveSummary(options.summary)));
  service.listRuns.mockImplementation(async (_org: string, query: AutoResolveRunQuery) => {
    const found = typeof runs === "function" ? runs(query) : runs;
    return axiosReply({ runs: found, total: found.length });
  });
  wrapper = mount(AlertAutoResolveRow, {
    props: {
      saved: options.saved ?? SAVED,
      alert: options.alert ?? ALERT,
      canAct: options.canAct ?? true,
      hideRuns: options.hideRuns ?? false,
    },
    global: {
      plugins: [i18n, store, router],
      provide: { store },
      stubs: { ...dropdownStubs, ...overlayStubs },
    },
  });
  await flushPromises();
  return wrapper;
};

afterEach(() => {
  wrapper?.unmount();
  queryClient.clear();
  vi.clearAllMocks();
});

describe("AlertAutoResolveRow", () => {
  it("shows the name, when it starts, its MCPs and who attached it", async () => {
    const w = await mountRow();

    expect(w.find(sel("name")).text()).toBe("Restart payments pods");
    expect(w.find(sel("starts")).text()).toContain("Starts when this alert fires");
    expect(w.findAll(sel("mcp")).map((chip) => chip.text())).toEqual(["Cluster"]);
    expect(w.find(sel("attached")).text()).toContain("Attached by ada@example.com on Nov 14, 2023");
    expect(w.find(sel("paused")).exists()).toBe(false);
    expect(w.find(sel("also")).exists()).toBe(false);
    expect(w.find(sel("open-run")).exists()).toBe(false);
  });

  it.each([
    [
      "an alert that opens incidents",
      { ...ALERT, creates_incident: true },
      HERE,
      "Starts after the incident analysis",
    ],
    ["an incident link", ALERT, { ...HERE, kind: "incident" as const }, "Suggested in Slack"],
  ])("says when it starts for %s", async (_case, alert, link, said) => {
    const w = await mountRow({ alert, saved: autoresolveSaved({ triggers: [link] }) });

    expect(w.find(sel("starts")).text()).toContain(said);
  });

  it("the switch pauses this alert's link at once", async () => {
    service.setSavedTriggerEnabled.mockResolvedValue(axiosReply(SAVED));
    const w = await mountRow({ saved: autoresolveSaved({ triggers: [ELSEWHERE, HERE] }) });

    await w.find(`${sel("switch")} button`).trigger("click");
    await flushPromises();

    expect(service.setSavedTriggerEnabled.mock.calls).toEqual([["default", "s1", "t-here", false]]);
  });

  it("a link that is off says Paused on this alert and its switch is off", async () => {
    const w = await mountRow({
      saved: autoresolveSaved({ triggers: [{ ...HERE, enabled: false }] }),
    });

    expect(w.find(sel("paused")).text()).toBe("Paused on this alert");
    expect(w.find(`${sel("switch")} button`).attributes("aria-checked")).toBe("false");
  });

  it.each([
    ["Slack approval is off", { slack_approval_available: false }],
    ["no approvals channel is chosen", { has_slack_channel: false }],
  ])("the switch resumes a paused link when %s", async (_case, summary) => {
    service.setSavedTriggerEnabled.mockResolvedValue(axiosReply(SAVED));
    const w = await mountRow({
      saved: autoresolveSaved({ triggers: [{ ...HERE, enabled: false }] }),
      summary,
    });

    await w.find(`${sel("switch")} button`).trigger("click");
    await flushPromises();

    expect(service.setSavedTriggerEnabled.mock.calls).toEqual([["default", "s1", "t-here", true]]);
  });

  it("a paused link says who paused it and when, in place of the attached line and the last run", async () => {
    const pausedAt = Date.now() - 5 * 60_000;
    const paused = {
      ...HERE,
      enabled: false,
      paused_by: "priya@example.com",
      paused_at_us: pausedAt * 1000,
    };
    const w = await mountRow({
      saved: autoresolveSaved({ triggers: [paused] }),
      runs: [autoresolveRunRow()],
    });

    const line = w.find(sel("paused-line"));
    expect(line.findAll("span").map((part) => part.text())).toEqual(
      expect.arrayContaining([
        `Paused by priya@example.com, ${relativeTimeText(pausedAt, Date.now())}`,
        "attached by ada@example.com on Nov 14, 2023",
      ]),
    );
    expect(w.find(sel("attached")).exists()).toBe(false);
    expect(w.text()).not.toContain("Last run");
    expect(w.find(sel("open-run")).exists()).toBe(false);
  });

  it("a paused link without a name says Paused, then who attached it", async () => {
    const w = await mountRow({
      saved: autoresolveSaved({ triggers: [{ ...HERE, enabled: false }] }),
      runs: [autoresolveRunRow()],
    });

    const parts = w
      .find(sel("paused-line"))
      .findAll("span")
      .map((part) => part.text());
    expect(parts).toEqual(["Paused", "·", "attached by ada@example.com on Nov 14, 2023"]);
    expect(w.text()).not.toContain("Last run");
  });

  it("a refused switch shows the server's sentence under the row and swings back", async () => {
    service.setSavedTriggerEnabled.mockRejectedValue(
      autoresolveRefusal(403, "You cannot update this alert."),
    );
    const w = await mountRow();

    await w.find(`${sel("switch")} button`).trigger("click");
    await flushPromises();

    expect(w.find(sel("refusal")).text()).toBe("You cannot update this alert.");
    expect(w.find(`${sel("switch")} button`).attributes("aria-checked")).toBe("true");
  });

  it("Remove asks with the shared dialog, then removes this alert's link, holding the alert's other switches", async () => {
    let removed: (view: unknown) => void = () => {};
    service.removeSavedTrigger.mockImplementation(() => new Promise((ok) => (removed = ok)));
    const w = await mountRow({ saved: autoresolveSaved({ triggers: [HERE, ELSEWHERE] }) });
    const other = await mountRow({ saved: autoresolveSaved({ id: "s2", triggers: [HERE] }) });
    const dialog = '[data-test="autoresolve-remove-link-dialog"]';
    expect(w.find(dialog).exists()).toBe(false);

    await w.find(sel("remove")).trigger("click");
    expect(w.find(`${dialog} [data-test="overlay-title"]`).text()).toBe(
      "Remove Restart payments pods from this alert?",
    );
    expect(w.find(dialog).text()).toContain("It still starts from Latency p99.");
    expect(service.removeSavedTrigger).not.toHaveBeenCalled();

    await w.find(`${dialog} [data-test="overlay-primary"]`).trigger("click");
    await flushPromises();
    expect(service.removeSavedTrigger.mock.calls).toEqual([["default", "s1", "t-here"]]);
    expect(other.find(`${sel("switch")} button`).attributes("disabled")).toBeDefined();
    removed(axiosReply(autoresolveSaved()));
    await flushPromises();
    expect(other.find(`${sel("switch")} button`).attributes("disabled")).toBeUndefined();
    w.unmount();
  });

  it("Edit asks the parent to open the edit mode", async () => {
    const w = await mountRow();

    await w.find(sel("edit")).trigger("click");

    expect(w.emitted("edit")).toEqual([[SAVED]]);
  });

  it.each([
    [
      "the person may not make changes through one of its MCPs",
      SAVED,
      { connections: [{ id: "c1", name: "Cluster", can_approve: false }] },
    ],
    [
      "one of its MCPs was removed",
      autoresolveSaved({
        triggers: [HERE],
        connections: [{ id: "c1", name: "Cluster", removed: true }],
      }),
      {},
    ],
  ])("has no Edit and no Swap when %s", async (_case, saved, summary) => {
    const w = await mountRow({ saved, summary });

    expect(w.find(sel("edit")).exists()).toBe(false);
    expect(w.find(sel("swap")).exists()).toBe(false);
    expect(w.find(sel("remove")).attributes("disabled")).toBeUndefined();
    expect(w.find(sel("run-now")).exists()).toBe(true);
    expect(w.find(sel("open-saved")).exists()).toBe(true);
  });

  it("someone who may not change the alert can neither switch, remove nor swap", async () => {
    const w = await mountRow({ canAct: false });

    expect(w.find(`${sel("switch")} button`).attributes("disabled")).toBeDefined();
    expect(w.find(sel("remove")).attributes("disabled")).toBeDefined();
    expect(w.find(sel("swap")).exists()).toBe(false);
  });

  it("the menu runs it now and opens the run", async () => {
    service.runSaved.mockResolvedValue(axiosReply({ run_id: "r-9" }));
    const push = vi.spyOn(router, "push");
    const w = await mountRow();

    await w.find(sel("run-now")).trigger("click");
    await flushPromises();

    // The run is on the row's alert, so the alert's own runs list it.
    expect(service.runSaved.mock.calls).toEqual([["default", "s1", { alert_id: "a-5xx" }]]);
    expect(push).toHaveBeenCalledWith({
      name: "autoresolveRun",
      params: { id: "r-9" },
      query: { org_identifier: "default" },
    });
  });

  it("a refused Run now shows the server's sentence under the row", async () => {
    service.runSaved.mockRejectedValue(
      autoresolveRefusal(409, "This AutoResolve already has a run in progress."),
    );
    const w = await mountRow();

    await w.find(sel("run-now")).trigger("click");
    await flushPromises();

    expect(w.find(sel("refusal")).text()).toBe("This AutoResolve already has a run in progress.");
  });

  it("the menu asks for a swap and opens the saved AutoResolve", async () => {
    const push = vi.spyOn(router, "push");
    const w = await mountRow();

    await w.find(sel("swap")).trigger("click");
    expect(w.emitted("swap")).toEqual([[SAVED]]);

    await w.find(sel("open-saved")).trigger("click");
    expect(push).toHaveBeenCalledWith({
      name: "autoresolveSaved",
      params: { id: "s1" },
      query: { org_identifier: "default" },
    });
  });

  it("names the other alerts it also starts from, each once", async () => {
    const w = await mountRow({
      saved: autoresolveSaved({
        triggers: [
          HERE,
          ELSEWHERE,
          { ...ELSEWHERE, id: "t-p99-incident", kind: "incident" },
          autoresolveSavedTrigger({ id: "t-gone", alert_id: "a-gone", alert_name: null }),
          autoresolveSavedTrigger({ id: "t-disk", alert_id: "a-disk", alert_name: "Disk full" }),
        ],
      }),
    });

    expect(w.find(sel("also")).text()).toBe("Also starts from Latency p99 and Disk full");
  });

  it("counts the other alerts the person cannot see, on the row and in the Remove dialog", async () => {
    const unseen = autoresolveSavedTrigger({
      id: "t-unseen",
      alert_id: "a-unseen",
      alert_name: null,
      alert_enabled: null,
      alert_hidden: true,
    });
    const w = await mountRow({ saved: autoresolveSaved({ triggers: [HERE, ELSEWHERE, unseen] }) });

    expect(w.find(sel("also")).text()).toBe(
      "Also starts from Latency p99 and 1 alert you cannot see",
    );

    await w.find(sel("remove")).trigger("click");
    expect(w.find('[data-test="autoresolve-remove-link-dialog"]').text()).toContain(
      "It still starts from Latency p99 and 1 alert you cannot see.",
    );
  });

  it("shows the last run with its state and opens it", async () => {
    const push = vi.spyOn(router, "push");
    const w = await mountRow({ runs: [autoresolveRunRow({ id: "r-7" })] });

    expect(service.listRuns).toHaveBeenCalledWith(
      "default",
      expect.objectContaining({ autoresolve_id: "s1", page_size: 1 }),
    );
    expect(w.find(sel("attached")).text()).toContain("Last run");
    expect(w.find(sel("attached")).text()).toContain("Worked");

    await w.find(sel("open-run")).trigger("click");
    expect(push).toHaveBeenCalledWith({
      name: "autoresolveRun",
      params: { id: "r-7" },
      query: { org_identifier: "default" },
    });
  });

  it("with hideRuns it reads no runs and offers no Run now", async () => {
    const w = await mountRow({ hideRuns: true, runs: [autoresolveRunRow({ id: "r-7" })] });

    expect(service.listRuns).not.toHaveBeenCalled();
    expect(w.find(sel("attached")).text()).not.toContain("Last run");
    expect(w.find(sel("open-run")).exists()).toBe(false);
    expect(w.find(sel("run-now")).exists()).toBe(false);
    expect(w.find(sel("open-saved")).exists()).toBe(true);
  });

  it("an AutoResolve that is live for another alert shows this alert's own last run", async () => {
    const push = vi.spyOn(router, "push");
    const other = autoresolveRunRow({ id: "r-p99", state: "investigating", ended_at_us: null });
    const own = autoresolveRunRow({ id: "r-5xx", state: "no_change" });
    const w = await mountRow({
      saved: autoresolveSaved({ triggers: [HERE, ELSEWHERE] }),
      // The AutoResolve's newest run is the other alert's; this alert's own run ended earlier.
      runs: (query) => (query.alert_id === ALERT.id ? [own] : [other, own]),
    });

    const attached = w.find(sel("attached")).text();
    expect(attached).toContain("No change");
    expect(attached).not.toContain("Investigating");

    await w.find(sel("open-run")).trigger("click");
    expect(push).toHaveBeenCalledWith({
      name: "autoresolveRun",
      params: { id: "r-5xx" },
      query: { org_identifier: "default" },
    });
  });
});
