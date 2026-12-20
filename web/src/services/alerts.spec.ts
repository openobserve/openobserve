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

import { describe, expect, it, beforeEach, vi } from "vitest";
import alerts, { alertActionErrorOf } from "@/services/alerts";
import http from "@/services/http";
import analytics from "@/services/product_analytics";
import { refreshOrgSummarySoon } from "@/services/orgSummaryRefresh";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/services/orgSummaryRefresh", () => ({ refreshOrgSummarySoon: vi.fn() }));

// Mock the http service
vi.mock("@/services/http", () => ({
  default: vi.fn(() => ({
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  })),
}));

describe("alerts service", () => {
  let mockHttpInstance: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockHttpInstance = {
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
    };
    (http as any).mockReturnValue(mockHttpInstance);
  });

  describe("list", () => {
    it("should make GET request to list alerts with correct parameters", async () => {
      const params = {
        page_num: 1,
        page_size: 20,
        sort_by: "name",
        desc: false,
        name: "test",
        org_identifier: "org123",
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await alerts.list(
        params.page_num,
        params.page_size,
        params.sort_by,
        params.desc,
        params.name,
        params.org_identifier,
      );

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/alerts?page_num=${params.page_num}&page_size=${params.page_size}&sort_by=${params.sort_by}&desc=${params.desc}&name=${params.name}`,
      );
    });
  });

  describe("listByFolderId", () => {
    it("should make GET request with folder_id when provided", async () => {
      const params = {
        page_num: 1,
        page_size: 20,
        sort_by: "name",
        desc: false,
        name: "test",
        org_identifier: "org123",
        folder_id: "folder456",
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await alerts.listByFolderId(
        params.page_num,
        params.page_size,
        params.sort_by,
        params.desc,
        params.name,
        params.org_identifier,
        params.folder_id,
      );

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/v2/${params.org_identifier}/alerts?sort_by=${params.sort_by}&desc=${params.desc}&name=${params.name}&folder=${params.folder_id}`,
      );
    });

    it("should make GET request with query when provided", async () => {
      const params = {
        page_num: 1,
        page_size: 20,
        sort_by: "name",
        desc: false,
        name: "test",
        org_identifier: "org123",
        query: "search_term",
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await alerts.listByFolderId(
        params.page_num,
        params.page_size,
        params.sort_by,
        params.desc,
        params.name,
        params.org_identifier,
        undefined,
        params.query,
      );

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/v2/${params.org_identifier}/alerts?sort_by=${params.sort_by}&desc=${params.desc}&name=${params.name}&alert_name_substring=${params.query}`,
      );
    });

    it("should make GET request with both folder_id and query when provided", async () => {
      const params = {
        page_num: 1,
        page_size: 20,
        sort_by: "name",
        desc: false,
        name: "test",
        org_identifier: "org123",
        folder_id: "folder456",
        query: "search_term",
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await alerts.listByFolderId(
        params.page_num,
        params.page_size,
        params.sort_by,
        params.desc,
        params.name,
        params.org_identifier,
        params.folder_id,
        params.query,
      );

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/v2/${params.org_identifier}/alerts?sort_by=${params.sort_by}&desc=${params.desc}&name=${params.name}&folder=${params.folder_id}&alert_name_substring=${params.query}`,
      );
    });

    it("should make GET request without optional parameters when not provided", async () => {
      const params = {
        page_num: 1,
        page_size: 20,
        sort_by: "name",
        desc: false,
        name: "test",
        org_identifier: "org123",
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await alerts.listByFolderId(
        params.page_num,
        params.page_size,
        params.sort_by,
        params.desc,
        params.name,
        params.org_identifier,
      );

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/v2/${params.org_identifier}/alerts?sort_by=${params.sort_by}&desc=${params.desc}&name=${params.name}`,
      );
    });
  });

  describe("create", () => {
    it("should make POST request to create alert", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "logs",
        stream_type: "logs",
        data: { name: "test-alert", enabled: true },
      };

      mockHttpInstance.post.mockResolvedValue({ data: { id: "alert123" } });

      await alerts.create(
        params.org_identifier,
        params.stream_name,
        params.stream_type,
        params.data,
      );

      expect(mockHttpInstance.post).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/${params.stream_name}/alerts?type=${params.stream_type}`,
        params.data,
      );
    });
  });

  describe("update", () => {
    it("should make PUT request to update alert with encoded name", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "logs",
        stream_type: "logs",
        data: { name: "test alert with spaces", enabled: true },
      };

      mockHttpInstance.put.mockResolvedValue({ data: { success: true } });

      await alerts.update(
        params.org_identifier,
        params.stream_name,
        params.stream_type,
        params.data,
      );

      expect(mockHttpInstance.put).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/${params.stream_name}/alerts/test%20alert%20with%20spaces?type=${params.stream_type}`,
        params.data,
      );
    });
  });

  describe("get_with_name", () => {
    it("should make GET request with encoded alert name", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "logs",
        alert_name: "test alert with spaces",
      };

      mockHttpInstance.get.mockResolvedValue({ data: { id: "alert123" } });

      await alerts.get_with_name(params.org_identifier, params.stream_name, params.alert_name);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/${params.stream_name}/alerts/test%20alert%20with%20spaces`,
      );
    });
  });

  describe("delete", () => {
    it("should make DELETE request with type parameter when provided", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "logs",
        alert_name: "test-alert",
        type: "logs",
      };

      mockHttpInstance.delete.mockResolvedValue({ data: { success: true } });

      await alerts.delete(
        params.org_identifier,
        params.stream_name,
        params.alert_name,
        params.type,
      );

      expect(mockHttpInstance.delete).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/${params.stream_name}/alerts/test-alert?type=${params.type}`,
      );
    });

    it("should make DELETE request without type parameter when type is empty", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "logs",
        alert_name: "test-alert",
        type: "",
      };

      mockHttpInstance.delete.mockResolvedValue({ data: { success: true } });

      await alerts.delete(
        params.org_identifier,
        params.stream_name,
        params.alert_name,
        params.type,
      );

      expect(mockHttpInstance.delete).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/${params.stream_name}/alerts/test-alert`,
      );
    });
  });

  describe("toggleState", () => {
    it("should make PUT request to toggle alert state", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "logs",
        alert_name: "test-alert",
        enable: true,
        stream_type: "logs",
      };

      mockHttpInstance.put.mockResolvedValue({ data: { enabled: true } });

      await alerts.toggleState(
        params.org_identifier,
        params.stream_name,
        params.alert_name,
        params.enable,
        params.stream_type,
      );

      expect(mockHttpInstance.put).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/${params.stream_name}/alerts/test-alert/enable?value=${params.enable}&type=${params.stream_type}`,
      );
    });
  });

  describe("preview", () => {
    it("should make GET request to preview alert", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "logs",
        alert_name: "test-alert",
        stream_type: "logs",
      };

      mockHttpInstance.get.mockResolvedValue({ data: { preview: "data" } });

      await alerts.preview(
        params.org_identifier,
        params.stream_name,
        params.alert_name,
        params.stream_type,
      );

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/${params.stream_name}/alerts/test-alert/preview?type=${params.stream_type}`,
      );
    });
  });

  describe("evaluate", () => {
    it("posts the unsaved alert to the dry run in its folder", async () => {
      const body = { alert: { stream_name: "app" } } as any;
      const signal = new AbortController().signal;
      mockHttpInstance.post.mockResolvedValue({ data: {} });

      await alerts.evaluate("org 1", body, "f1", signal);

      expect(mockHttpInstance.post).toHaveBeenCalledWith("/api/v2/org%201/alerts/evaluate", body, {
        params: { folder: "f1" },
        signal,
        silentForbidden: true,
      });
    });

    it.each([
      ["a user-pressed test", undefined, 1],
      ["a dry run the UI starts itself", { track: false }, 0],
    ])("tracks %s", async (_name, options, calls) => {
      mockHttpInstance.post.mockResolvedValue({ data: {} });
      await alerts.evaluate("org", { alert: {} } as any, undefined, undefined, options);
      expect(analytics.track).toHaveBeenCalledTimes(calls);
    });
  });

  describe("create_by_alert_id", () => {
    it("should make POST request with folder_id when provided", async () => {
      const params = {
        org_identifier: "org123",
        data: { name: "test-alert", enabled: true },
        folder_id: "folder456",
      };

      mockHttpInstance.post.mockResolvedValue({ data: { id: "alert123" } });

      await alerts.create_by_alert_id(params.org_identifier, params.data, params.folder_id);

      expect(mockHttpInstance.post).toHaveBeenCalledWith(
        `/api/v2/${params.org_identifier}/alerts?folder=${params.folder_id}`,
        params.data,
      );
    });

    it("should make POST request without folder_id when not provided", async () => {
      const params = {
        org_identifier: "org123",
        data: { name: "test-alert", enabled: true },
      };

      mockHttpInstance.post.mockResolvedValue({ data: { id: "alert123" } });

      await alerts.create_by_alert_id(params.org_identifier, params.data);

      expect(mockHttpInstance.post).toHaveBeenCalledWith(
        `/api/v2/${params.org_identifier}/alerts`,
        params.data,
      );
    });
  });

  describe("update_by_alert_id", () => {
    it("should make PUT request with folder_id when provided", async () => {
      const params = {
        org_identifier: "org123",
        data: { id: "alert123", name: "test-alert", enabled: true },
        folder_id: "folder456",
      };

      mockHttpInstance.put.mockResolvedValue({ data: { success: true } });

      await alerts.update_by_alert_id(params.org_identifier, params.data, params.folder_id);

      expect(mockHttpInstance.put).toHaveBeenCalledWith(
        `/api/v2/${params.org_identifier}/alerts/${params.data.id}?folder=${params.folder_id}`,
        params.data,
      );
    });

    it("should make PUT request without folder_id when not provided", async () => {
      const params = {
        org_identifier: "org123",
        data: { id: "alert123", name: "test-alert", enabled: true },
      };

      mockHttpInstance.put.mockResolvedValue({ data: { success: true } });

      await alerts.update_by_alert_id(params.org_identifier, params.data);

      expect(mockHttpInstance.put).toHaveBeenCalledWith(
        `/api/v2/${params.org_identifier}/alerts/${params.data.id}`,
        params.data,
      );
    });

    it("sends the editor's version as If-Match so a stale save fails", async () => {
      const data = { id: "alert123", name: "test-alert" };
      mockHttpInstance.put.mockResolvedValue({ data: {} });

      await alerts.update_by_alert_id("org123", data, "f1", '"1765000000123456"');

      expect(mockHttpInstance.put).toHaveBeenCalledWith(
        "/api/v2/org123/alerts/alert123?folder=f1",
        data,
        { headers: { "If-Match": '"1765000000123456"' } },
      );
    });

    it("sends no If-Match without a version, so the save stays unconditional", async () => {
      const data = { id: "alert123", name: "test-alert" };
      mockHttpInstance.put.mockResolvedValue({ data: {} });

      await alerts.update_by_alert_id("org123", data, "f1", null);

      expect(mockHttpInstance.put).toHaveBeenCalledWith(
        "/api/v2/org123/alerts/alert123?folder=f1",
        data,
      );
    });
  });

  describe("delete_by_alert_id", () => {
    it("should make DELETE request with folder_id when provided", async () => {
      const params = {
        org_identifier: "org123",
        alert_id: "alert123",
        folder_id: "folder456",
      };

      mockHttpInstance.delete.mockResolvedValue({ data: { success: true } });

      await alerts.delete_by_alert_id(params.org_identifier, params.alert_id, params.folder_id);

      expect(mockHttpInstance.delete).toHaveBeenCalledWith(
        `/api/v2/${params.org_identifier}/alerts/${params.alert_id}?folder=${params.folder_id}`,
      );
    });

    it("should make DELETE request without folder_id when not provided", async () => {
      const params = {
        org_identifier: "org123",
        alert_id: "alert123",
      };

      mockHttpInstance.delete.mockResolvedValue({ data: { success: true } });

      await alerts.delete_by_alert_id(params.org_identifier, params.alert_id);

      expect(mockHttpInstance.delete).toHaveBeenCalledWith(
        `/api/v2/${params.org_identifier}/alerts/${params.alert_id}`,
      );
    });
  });

  describe("toggle_state_by_alert_id", () => {
    it("should make PATCH request with folder_id when provided", async () => {
      const params = {
        org_identifier: "org123",
        alert_id: "alert123",
        enable: true,
        folder_id: "folder456",
      };

      mockHttpInstance.patch.mockResolvedValue({ data: { enabled: true } });

      await alerts.toggle_state_by_alert_id(
        params.org_identifier,
        params.alert_id,
        params.enable,
        params.folder_id,
      );

      expect(mockHttpInstance.patch).toHaveBeenCalledWith(
        `/api/v2/${params.org_identifier}/alerts/${params.alert_id}/enable?value=${params.enable}&folder=${params.folder_id}`,
      );
    });

    it("should make PATCH request without folder_id when not provided", async () => {
      const params = {
        org_identifier: "org123",
        alert_id: "alert123",
        enable: false,
      };

      mockHttpInstance.patch.mockResolvedValue({ data: { enabled: false } });

      await alerts.toggle_state_by_alert_id(params.org_identifier, params.alert_id, params.enable);

      expect(mockHttpInstance.patch).toHaveBeenCalledWith(
        `/api/v2/${params.org_identifier}/alerts/${params.alert_id}/enable?value=${params.enable}`,
      );
    });
  });

  describe("get_by_alert_id", () => {
    it("should make GET request with folder_id when provided", async () => {
      const params = {
        org_identifier: "org123",
        alert_id: "alert123",
        folder_id: "folder456",
      };

      mockHttpInstance.get.mockResolvedValue({ data: { id: "alert123" } });

      await alerts.get_by_alert_id(params.org_identifier, params.alert_id, params.folder_id);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/v2/${params.org_identifier}/alerts/${params.alert_id}?folder=${params.folder_id}`,
      );
    });

    it("should make GET request without folder_id when not provided", async () => {
      const params = {
        org_identifier: "org123",
        alert_id: "alert123",
      };

      mockHttpInstance.get.mockResolvedValue({ data: { id: "alert123" } });

      await alerts.get_by_alert_id(params.org_identifier, params.alert_id);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/v2/${params.org_identifier}/alerts/${params.alert_id}`,
      );
    });
  });

  describe("composite alert contracts", () => {
    it("validates a draft through the advisory composite endpoint", async () => {
      const body = {
        composite_condition: {
          expression: "{id-a} && {id-b}",
          warning_counts_as_firing: true,
          stale_child_policy: "use_last_state" as const,
        },
        composite_id: "composite-1",
        folder_id: "payments",
      };
      mockHttpInstance.post.mockResolvedValue({ data: { valid: true } });

      await alerts.validateComposite("org123", body);

      expect(mockHttpInstance.post).toHaveBeenCalledWith(
        "/api/v2/org123/alerts/composites/validate",
        body,
      );
    });

    it("loads references for the chip, drawer, and delete-conflict flow", async () => {
      mockHttpInstance.get.mockResolvedValue({ data: { references: [] } });

      await alerts.getCompositeReferences("org123", "child/id");

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        "/api/v2/org123/alerts/child%2Fid/composite-references",
      );
    });

    it("preserves the child-referenced 409 response for the caller to render", async () => {
      const conflict = {
        response: {
          status: 409,
          data: {
            code: "child_referenced",
            references: [{ alert_id: "parent-1", name: "Checkout degraded" }],
            hidden_reference_count: 2,
          },
        },
      };
      mockHttpInstance.delete.mockRejectedValue(conflict);

      await expect(alerts.delete_by_alert_id("org123", "child-1")).rejects.toEqual(conflict);
    });
  });

  describe("list_by_slo", () => {
    it("should filter to SLO alerts, not just to the slo_id", async () => {
      mockHttpInstance.get.mockResolvedValue({ data: { list: [] } });

      await alerts.list_by_slo("org123", "slo-123");

      // `alert_type=slo` is load-bearing, not belt-and-braces. Absent, the
      // param defaults to `all`, and on enterprise builds the handler then
      // APPENDS every anomaly-detection config in the org to the response —
      // those rows never went through the SQL `slo_id` predicate, so they come
      // back regardless of which SLO was asked for. Callers count this list to
      // tell a user how many alerts an SLO delete destroys.
      const url = mockHttpInstance.get.mock.calls[0][0] as string;
      expect(url).toContain("/api/v2/org123/alerts");
      expect(url).toContain("slo_id=slo-123");
      expect(url).toContain("alert_type=slo");
    });

    it("should encode the slo id", async () => {
      mockHttpInstance.get.mockResolvedValue({ data: { list: [] } });

      await alerts.list_by_slo("org123", "a b&c");

      expect(mockHttpInstance.get.mock.calls[0][0]).toContain("slo_id=a%20b%26c");
    });
  });

  describe("move_to_another_folder", () => {
    it("should make PATCH request with folder_id when provided", async () => {
      const params = {
        org_identifier: "org123",
        data: { alert_ids: ["alert123"], target_folder: "folder789" },
        folder_id: "folder456",
      };

      mockHttpInstance.patch.mockResolvedValue({ data: { success: true } });

      await alerts.move_to_another_folder(params.org_identifier, params.data, params.folder_id);

      expect(mockHttpInstance.patch).toHaveBeenCalledWith(
        `/api/v2/${params.org_identifier}/alerts/move?folder=${params.folder_id}`,
        params.data,
      );
    });

    it("should make PATCH request without folder_id when not provided", async () => {
      const params = {
        org_identifier: "org123",
        data: { alert_ids: ["alert123"], target_folder: "folder789" },
      };

      mockHttpInstance.patch.mockResolvedValue({ data: { success: true } });

      await alerts.move_to_another_folder(params.org_identifier, params.data);

      expect(mockHttpInstance.patch).toHaveBeenCalledWith(
        `/api/v2/${params.org_identifier}/alerts/move`,
        params.data,
      );
    });
  });

  describe("ack and mute", () => {
    const BASE = "/api/v2/acme/alerts/a%2F1";

    it("acks a group of the firing the caller saw", async () => {
      mockHttpInstance.post.mockResolvedValue({ data: { changed: true, acks: [] } });
      const body = { group_key: "k1", firing_started_at: 1_790_000_000_000_000 };
      await alerts.ackAlert("acme", "a/1", body);
      expect(mockHttpInstance.post).toHaveBeenCalledWith(`${BASE}/ack`, body, {});
    });

    it("acks every firing group and takes over, with the folder for the permission check", async () => {
      mockHttpInstance.post.mockResolvedValue({ data: { changed: true, acks: [] } });
      await alerts.ackAlert("acme", "a/1", { all_groups: true, take_over: true }, "payments");
      expect(mockHttpInstance.post).toHaveBeenCalledWith(
        `${BASE}/ack`,
        { all_groups: true, take_over: true },
        { params: { folder: "payments" } },
      );
    });

    it("unacks one group", async () => {
      mockHttpInstance.post.mockResolvedValue({ data: { changed: true } });
      await alerts.unackAlert("acme", "a/1", { group_key: "" });
      expect(mockHttpInstance.post).toHaveBeenCalledWith(`${BASE}/unack`, { group_key: "" }, {});
    });

    it("lists the acks in force", async () => {
      mockHttpInstance.get.mockResolvedValue({ data: { acks: [] } });
      await alerts.listAlertAcks("acme", "a/1");
      expect(mockHttpInstance.get).toHaveBeenCalledWith(`${BASE}/acks`, {});
    });

    it("mutes through the alert route", async () => {
      mockHttpInstance.post.mockResolvedValue({ data: { downtime_id: "d1" } });
      const body = { until_clear: true, group_keys: ["k1"] };
      await alerts.muteAlert("acme", "a/1", body);
      expect(mockHttpInstance.post).toHaveBeenCalledWith(`${BASE}/mute`, body, {});
    });

    it("extends a quick mute with the version the caller saw", async () => {
      mockHttpInstance.post.mockResolvedValue({ data: { version: 3 } });
      await alerts.extendAlertMute("acme", "a/1", "d 1", { version: 2, minutes: 60 });
      expect(mockHttpInstance.post).toHaveBeenCalledWith(
        `${BASE}/mute/d%201/extend`,
        { version: 2, minutes: 60 },
        {},
      );
    });

    it("cancels a quick mute", async () => {
      mockHttpInstance.post.mockResolvedValue({ data: {} });
      await alerts.cancelAlertMute("acme", "a/1", "d1", "payments");
      expect(mockHttpInstance.post).toHaveBeenCalledWith(`${BASE}/mute/d1/cancel`, undefined, {
        params: { folder: "payments" },
      });
    });
  });

  describe("alertActionErrorOf", () => {
    const failure = (status: number, data: unknown) => ({ response: { status, data } });

    it("reads a refusal with who is on call and who can act", () => {
      const data = {
        code: "ack_refused",
        message: "Ack needs Admin or Editor",
        rule: "role",
        on_call: [{ email: "dana@acme.io", team: "Payments" }],
        can_act: [{ email: "lee@acme.io", name: "Lee" }],
      };
      expect(alertActionErrorOf(failure(403, data))).toEqual(data);
    });

    it("reads the 409 codes", () => {
      expect(alertActionErrorOf(failure(409, { code: "not_firing" }))).toEqual({
        code: "not_firing",
      });
      expect(
        alertActionErrorOf(failure(409, { code: "firing_changed", firing_started_at: 7 })),
      ).toEqual({ code: "firing_changed", firing_started_at: 7 });
    });

    it("ignores an error that carries no known code", () => {
      expect(alertActionErrorOf(failure(403, { message: "Unauthorized Access" }))).toBeNull();
      expect(alertActionErrorOf(failure(409, { code: "something_else" }))).toBeNull();
      expect(alertActionErrorOf(failure(500, { code: "not_firing" }))).toBeNull();
      expect(alertActionErrorOf(new Error("network"))).toBeNull();
      expect(alertActionErrorOf(undefined)).toBeNull();
    });
  });

  describe("error handling", () => {
    it("should handle API errors gracefully for list method", async () => {
      const error = new Error("Network error");
      mockHttpInstance.get.mockRejectedValue(error);

      await expect(alerts.list(1, 20, "name", false, "test", "org123")).rejects.toThrow(
        "Network error",
      );
    });

    it("should handle API errors gracefully for create method", async () => {
      const error = new Error("Validation error");
      mockHttpInstance.post.mockRejectedValue(error);

      await expect(alerts.create("org123", "logs", "logs", { name: "test" })).rejects.toThrow(
        "Validation error",
      );
    });

    it("should handle API errors gracefully for update method", async () => {
      const error = new Error("Not found");
      mockHttpInstance.put.mockRejectedValue(error);

      await expect(alerts.update("org123", "logs", "logs", { name: "test" })).rejects.toThrow(
        "Not found",
      );
    });

    it("should handle API errors gracefully for delete method", async () => {
      const error = new Error("Forbidden");
      mockHttpInstance.delete.mockRejectedValue(error);

      await expect(alerts.delete("org123", "logs", "test", "logs")).rejects.toThrow("Forbidden");
    });
  });

  describe("product analytics", () => {
    it("tracks alert_created once the request resolves and returns the response", async () => {
      const response = { data: { code: 200 } };
      mockHttpInstance.post.mockResolvedValue(response);

      await expect(alerts.create("org123", "logs", "logs", { name: "a" })).resolves.toBe(response);

      expect(analytics.track).toHaveBeenCalledTimes(1);
      expect(analytics.track).toHaveBeenCalledWith("alert_created");
    });

    it("does not track alert_created when the request rejects", async () => {
      mockHttpInstance.post.mockRejectedValue(new Error("boom"));

      await expect(alerts.create("org123", "logs", "logs", { name: "a" })).rejects.toThrow("boom");

      expect(analytics.track).not.toHaveBeenCalled();
    });

    it("tracks alert_created from create_by_alert_id once the request resolves and returns the response", async () => {
      const response = { data: { code: 200 } };
      mockHttpInstance.post.mockResolvedValue(response);

      await expect(alerts.create_by_alert_id("org123", { name: "a" }, "f1")).resolves.toBe(
        response,
      );

      expect(analytics.track).toHaveBeenCalledTimes(1);
      expect(analytics.track).toHaveBeenCalledWith("alert_created");
    });

    it("does not track alert_created from create_by_alert_id when the request rejects", async () => {
      mockHttpInstance.post.mockRejectedValue(new Error("boom"));

      await expect(alerts.create_by_alert_id("org123", { name: "a" }, "f1")).rejects.toThrow(
        "boom",
      );

      expect(analytics.track).not.toHaveBeenCalled();
    });

    it("tracks alert_created from clone_by_id once the request resolves and returns the response", async () => {
      const response = { data: { code: 200 } };
      mockHttpInstance.post.mockResolvedValue(response);

      await expect(alerts.clone_by_id("org123", "a1", { name: "copy" }, "f1")).resolves.toBe(
        response,
      );

      expect(analytics.track).toHaveBeenCalledTimes(1);
      expect(analytics.track).toHaveBeenCalledWith("alert_created");
    });

    it("does not track alert_created from clone_by_id when the request rejects", async () => {
      mockHttpInstance.post.mockRejectedValue(new Error("boom"));

      await expect(alerts.clone_by_id("org123", "a1", { name: "copy" }, "f1")).rejects.toThrow(
        "boom",
      );

      expect(analytics.track).not.toHaveBeenCalled();
    });
  });

  describe("product analytics: alert lifecycle", () => {
    const cases: Array<[string, string, () => Promise<unknown>, unknown[]]> = [
      [
        "update_by_alert_id",
        "put",
        () => alerts.update_by_alert_id("org1", { id: "a1" }),
        ["alert_updated"],
      ],
      [
        "update_by_alert_id composite",
        "put",
        () => alerts.update_by_alert_id("org1", { id: "a1", alert_type: "composite" }),
        ["alert_updated"],
      ],
      [
        "delete_by_alert_id",
        "delete",
        () => alerts.delete_by_alert_id("org1", "a1"),
        ["alert_deleted", { count: 1 }],
      ],
      [
        "bulkDelete",
        "delete",
        () => alerts.bulkDelete("org1", { ids: ["a", "b"] }),
        ["alert_deleted", { count: 2 }],
      ],
      [
        "toggle_state_by_alert_id enable",
        "patch",
        () => alerts.toggle_state_by_alert_id("org1", "a1", true),
        ["alert_enabled", { count: 1 }],
      ],
      [
        "toggle_state_by_alert_id disable",
        "patch",
        () => alerts.toggle_state_by_alert_id("org1", "a1", false),
        ["alert_disabled", { count: 1 }],
      ],
      [
        "bulkToggleState",
        "post",
        () => alerts.bulkToggleState("org1", false, { ids: ["a", "b"] }),
        ["alert_disabled", { count: 2 }],
      ],
      [
        "trigger_alert",
        "patch",
        () => alerts.trigger_alert("org1", "a1"),
        ["alert_manually_triggered"],
      ],
      [
        "retrain_by_id",
        "patch",
        () => alerts.retrain_by_id("org1", "a1"),
        ["anomaly_detection_training_started"],
      ],
    ];

    it.each(cases)("%s tracks once the request resolves", async (_label, verb, call, args) => {
      const response = { data: { successful: ["a", "b"], unsuccessful: [], success: true } };
      mockHttpInstance[verb].mockResolvedValue(response);

      await expect(call()).resolves.toBe(response);

      expect(analytics.track).toHaveBeenCalledTimes(1);
      expect(analytics.track).toHaveBeenCalledWith(...args);
    });

    it.each(cases)("%s does not track when the request rejects", async (_label, verb, call) => {
      mockHttpInstance[verb].mockRejectedValue(new Error("boom"));

      await expect(call()).rejects.toThrow("boom");

      expect(analytics.track).not.toHaveBeenCalled();
    });

    it.each([
      ["bulkDelete", "delete", () => alerts.bulkDelete("org1", { ids: ["a"] })],
      ["bulkToggleState", "post", () => alerts.bulkToggleState("org1", true, { ids: ["a"] })],
    ] as Array<[string, string, () => Promise<unknown>]>)(
      "%s does not track when nothing was affected",
      async (_label, verb, call) => {
        mockHttpInstance[verb].mockResolvedValue({ data: { successful: [], unsuccessful: ["a"] } });

        await call();

        expect(analytics.track).not.toHaveBeenCalled();
      },
    );
  });

  describe("org summary refresh", () => {
    it.each([
      ["create", () => alerts.create("org123", "logs", "logs", { name: "a" })],
      ["create_by_alert_id", () => alerts.create_by_alert_id("org123", { name: "a" }, "f1")],
      ["clone_by_id", () => alerts.clone_by_id("org123", "a1", { name: "copy" }, "f1")],
    ])("asks for a summary refresh after %s succeeds", async (_name, call) => {
      mockHttpInstance.post.mockResolvedValue({ data: {} });
      await call();
      expect(refreshOrgSummarySoon).toHaveBeenCalledTimes(1);
      expect(refreshOrgSummarySoon).toHaveBeenCalledWith("org123");
    });

    it("asks for no refresh when a clone fails", async () => {
      mockHttpInstance.post.mockRejectedValue(new Error("boom"));
      await expect(alerts.clone_by_id("org123", "a1", {}, "f1")).rejects.toThrow("boom");
      expect(refreshOrgSummarySoon).not.toHaveBeenCalled();
    });
  });
});
