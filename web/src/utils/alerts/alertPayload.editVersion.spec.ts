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
  isAggregationEnabled: { value: false },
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
