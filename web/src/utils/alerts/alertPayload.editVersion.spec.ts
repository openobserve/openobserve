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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "@/lib/feedback/Toast/useToast";
import alertsService from "@/services/alerts";
import {
  editVersionOf,
  isEditConflict,
  prepareAndSaveAlert,
  versionAfterSave,
} from "./alertPayload";

vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn(() => vi.fn()) }));
vi.mock("@/services/alerts", () => ({
  default: { update_by_alert_id: vi.fn(), create_by_alert_id: vi.fn() },
}));

const editedJson = () => ({
  id: "alert-1",
  name: "existing_alert",
  is_real_time: "false",
  context_attributes: {},
  query_condition: { type: "custom", conditions: [], vrl_function: "" },
  trigger_condition: { threshold: 999 },
  destinations: ["email"],
});

const contextWith = (editVersion: { value: string | null }) => ({
  store: { state: { selectedOrganization: { identifier: "org" }, userInfo: { email: "a@b.c" } } },
  t: (key: string) => key,
  props: { isUpdated: true },
  emit: vi.fn(),
  router: { currentRoute: { value: { query: { folder: "default" } } } },
  activeFolderId: { value: "default" },
  handleAlertError: vi.fn(),
  editVersion,
});

describe("the JSON editor save keeps the edit version", () => {
  beforeEach(() => vi.clearAllMocks());

  it("sends it as If-Match and takes the version the save wrote", async () => {
    (alertsService.update_by_alert_id as any).mockResolvedValue({
      data: {},
      headers: { etag: '"7"' },
    });
    const editVersion = { value: '"6"' as string | null };

    const saved = await prepareAndSaveAlert(editedJson(), contextWith(editVersion));

    expect(saved).toBe(true);
    const [, payload, folder, version] = (alertsService.update_by_alert_id as any).mock.calls[0];
    expect(folder).toBe("default");
    expect(version).toBe('"6"');
    expect(payload.trigger_condition.threshold).toBe(999);
    expect(editVersion.value).toBe('"7"');
  });

  it("hands a conflict to the editor's error handler and keeps the version it opened", async () => {
    const conflict = {
      response: { status: 409, data: { error_detail: "alert_edit_conflict" } },
    };
    (alertsService.update_by_alert_id as any).mockRejectedValue(conflict);
    const editVersion = { value: '"6"' as string | null };
    const context = contextWith(editVersion);

    const saved = await prepareAndSaveAlert(editedJson(), context);

    expect(saved).toBe(false);
    expect(context.handleAlertError).toHaveBeenCalledWith(conflict);
    expect(context.emit).not.toHaveBeenCalled();
    expect(editVersion.value).toBe('"6"');
  });
});

describe("the JSON editor save sends conditions the server accepts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (alertsService.update_by_alert_id as any).mockResolvedValue({ data: {}, headers: {} });
  });

  const emptyGroup = { filterType: "group", logicalOperator: "AND", conditions: [], groupId: "g1" };

  it.each(["sql", "promql"])("sends an empty list for a %s alert, not {}", async (type) => {
    const json = editedJson();
    json.query_condition = { type, conditions: emptyGroup as any, vrl_function: "" };

    await prepareAndSaveAlert(json, contextWith({ value: null }));

    const [, payload] = (alertsService.update_by_alert_id as any).mock.calls[0];
    expect(payload.query_condition.conditions).toEqual([]);
  });

  it("keeps a filter alert's conditions as a version 2 tree", async () => {
    const json = editedJson();
    json.query_condition = { type: "custom", conditions: emptyGroup as any, vrl_function: "" };

    await prepareAndSaveAlert(json, contextWith({ value: null }));

    const [, payload] = (alertsService.update_by_alert_id as any).mock.calls[0];
    expect(payload.query_condition.conditions).toMatchObject({ version: 2 });
  });
});

describe("the JSON editor save keeps the aggregation the JSON holds", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (alertsService.update_by_alert_id as any).mockResolvedValue({ data: {}, headers: {} });
  });

  const count = {
    function: "count",
    group_by: [],
    having: { column: "n", operator: ">", value: 5 },
  };
  const perRow = { ...count, multi_alert: true };

  it.each([
    ["a Builder alert's", "custom", count, count],
    ["one alert per row in SQL", "sql", perRow, perRow],
    ["none for a Builder alert without one", "custom", undefined, null],
    ["none for SQL that counts rows", "sql", count, null],
    ["none for PromQL", "promql", perRow, null],
  ])("sends %s", async (_what, type, aggregation, sent) => {
    const json: any = editedJson();
    json.query_condition = { type, conditions: [], vrl_function: "", aggregation };

    await prepareAndSaveAlert(json, contextWith({ value: null }));

    const [, payload] = (alertsService.update_by_alert_id as any).mock.calls[0];
    expect(payload.query_condition.aggregation).toEqual(sent);
  });
});

it("sends the variables of the JSON editor as the server's map", async () => {
  vi.clearAllMocks();
  const rows = [
    { key: "team", value: "sre", id: "1" },
    { key: " ", value: "x", id: "2" },
  ];
  for (const context_attributes of [rows, { team: "sre" }] as any[])
    await prepareAndSaveAlert(
      { ...editedJson(), context_attributes },
      contextWith({ value: null }),
    );
  const sent = (alertsService.update_by_alert_id as any).mock.calls;
  expect(sent.map(([, payload]: any) => payload.context_attributes)).toEqual([
    { team: "sre" },
    { team: "sre" },
  ]);
});

describe("the JSON editor save writes the AutoResolves picked in Destinations", () => {
  beforeEach(() => vi.clearAllMocks());

  const PLAN = {
    unlinks: [],
    links: ["ar-1"],
    displaced: [],
    createsIncident: false,
    unlinked: [],
  };
  const picks = (selected: string[]) => ({
    selected,
    prepare: vi.fn(async () => PLAN),
    apply: vi.fn(async () => {}),
  });
  const noDestination = () => ({ ...editedJson(), destinations: [] });
  const lastToast = () => (toast as any).mock.calls.at(-1)[0].message;
  const saving = { createsIncident: false, isRealTime: false };

  it("fixes the plan before the edited alert saves and writes it after, by its id", async () => {
    (alertsService.update_by_alert_id as any).mockResolvedValue({ data: {}, headers: {} });
    const autoResolvePicks = picks(["ar-1"]);

    await prepareAndSaveAlert(noDestination(), {
      ...contextWith({ value: null }),
      autoResolvePicks,
    });

    const order = (fn: any) => fn.mock.invocationCallOrder[0];
    expect(autoResolvePicks.prepare).toHaveBeenCalledWith("alert-1", "org", saving);
    expect(order(autoResolvePicks.prepare)).toBeLessThan(order(alertsService.update_by_alert_id));
    expect(autoResolvePicks.apply).toHaveBeenCalledWith("alert-1", "org", PLAN);
    expect(lastToast()).toBe("toastMessages.alerts.alertUpdatedSuccessfully");
  });

  it("applies them to a new alert by the id the server gave it", async () => {
    (alertsService.create_by_alert_id as any).mockResolvedValue({ data: { id: "new-1" } });
    const autoResolvePicks = picks(["ar-1"]);
    const context = { ...contextWith({ value: null }), props: { isUpdated: false } };

    await prepareAndSaveAlert(noDestination(), { ...context, autoResolvePicks });

    expect(autoResolvePicks.prepare).toHaveBeenCalledWith("", "org", saving);
    expect(autoResolvePicks.apply).toHaveBeenCalledWith("new-1", "org", PLAN);
    expect(lastToast()).toBe("toastMessages.alerts.alertSavedSuccessfully");
  });

  it("writes no plan when the server refuses the alert", async () => {
    (alertsService.update_by_alert_id as any).mockRejectedValue(new Error("refused"));
    const autoResolvePicks = picks(["ar-1"]);

    await prepareAndSaveAlert(editedJson(), { ...contextWith({ value: null }), autoResolvePicks });

    expect(autoResolvePicks.apply).not.toHaveBeenCalled();
  });

  it("plans for the alert the JSON holds: an incident alert, or a real-time one", async () => {
    (alertsService.update_by_alert_id as any).mockResolvedValue({ data: {}, headers: {} });
    const autoResolvePicks = picks(["ar-1"]);

    await prepareAndSaveAlert(
      { ...editedJson(), creates_incident: true, is_real_time: "true" },
      { ...contextWith({ value: null }), autoResolvePicks },
    );

    expect(autoResolvePicks.prepare).toHaveBeenCalledWith("alert-1", "org", {
      createsIncident: true,
      isRealTime: true,
    });
  });

  it("still says an alert with no destination and no pick notifies nobody", async () => {
    (alertsService.update_by_alert_id as any).mockResolvedValue({ data: {}, headers: {} });

    await prepareAndSaveAlert(noDestination(), {
      ...contextWith({ value: null }),
      autoResolvePicks: picks([]),
    });

    expect(lastToast()).toBe("alerts.messages.alertUpdatedNoDestination");
  });

  it("does not count the picks of an alert the JSON makes real-time as a target", async () => {
    (alertsService.update_by_alert_id as any).mockResolvedValue({ data: {}, headers: {} });

    await prepareAndSaveAlert(
      { ...noDestination(), is_real_time: "true" },
      { ...contextWith({ value: null }), autoResolvePicks: picks(["ar-1"]) },
    );

    expect(lastToast()).toBe("alerts.messages.alertUpdatedNoDestination");
  });
});

describe("the JSON editor save asks for recovery only with someone to tell", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (alertsService.update_by_alert_id as any).mockResolvedValue({ data: {}, headers: {} });
  });

  it.each([
    ["no destination", [], false],
    ["a destination", ["email"], true],
  ])("with %s", async (_what, destinations, sent) => {
    await prepareAndSaveAlert(
      {
        ...editedJson(),
        destinations,
        notify_on_recovery: true,
        recovery_destinations: ["email"],
      },
      contextWith({ value: null }),
    );

    const [, payload] = (alertsService.update_by_alert_id as any).mock.calls[0];
    expect(payload.notify_on_recovery).toBe(sent);
    expect(payload.recovery_destinations).toEqual(sent ? ["email"] : []);
  });
});

describe("edit version helpers", () => {
  it("quote a GET body's version and read none from an alert without one", () => {
    expect(editVersionOf({ version: 1765000000000001 })).toBe('"1765000000000001"');
    expect(editVersionOf({ version: 0 })).toBe('"0"');
    expect(editVersionOf({})).toBeNull();
    expect(editVersionOf({ version: null })).toBeNull();
  });

  it("take the next version from the save's ETag, or none for an unconditional save", () => {
    expect(versionAfterSave({ headers: { etag: '"9"' } })).toBe('"9"');
    expect(versionAfterSave({ headers: {} })).toBeNull();
    expect(versionAfterSave(undefined)).toBeNull();
  });

  it("tell an edit conflict from other 409s", () => {
    const of = (status: number, detail?: string) => ({
      response: { status, data: { error_detail: detail } },
    });
    expect(isEditConflict(of(409, "alert_edit_conflict"))).toBe(true);
    expect(isEditConflict(of(409))).toBe(false);
    expect(isEditConflict(of(400, "alert_edit_conflict"))).toBe(false);
    expect(isEditConflict(new Error("network"))).toBe(false);
  });
});
