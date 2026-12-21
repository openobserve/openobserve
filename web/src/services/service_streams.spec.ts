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
import serviceStreams, {
  getSemanticGroups,
  correlate,
  getDimensionAnalytics,
  buildChipDimensionsFromFilters,
  chipDimensionGroups,
  groupsForChips,
  type CorrelationResponse,
  type FieldAlias,
} from "@/services/service_streams";
import http from "@/services/http";
import store from "@/stores";
import { correlatedByLabel } from "@/plugins/correlation/correlationHeader";

vi.mock("@/services/http", () => ({
  default: vi.fn(() => ({
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  })),
}));

const ORG = "test-org";

describe("service_streams service", () => {
  let mockHttpInstance: {
    get: ReturnType<typeof vi.fn>;
    post: ReturnType<typeof vi.fn>;
    put: ReturnType<typeof vi.fn>;
    patch: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockHttpInstance = {
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
    };
    (http as unknown as ReturnType<typeof vi.fn>).mockReturnValue(mockHttpInstance);
  });

  // -------------------------------------------------------------------------
  describe("module export", () => {
    it("exports a default object", () => {
      expect(serviceStreams).toBeDefined();
      expect(typeof serviceStreams).toBe("object");
    });

    it("default export includes getSemanticGroups", () => {
      expect(typeof serviceStreams.getSemanticGroups).toBe("function");
    });

    it("default export includes correlate", () => {
      expect(typeof serviceStreams.correlate).toBe("function");
    });

    it("default export includes getDimensionAnalytics", () => {
      expect(typeof serviceStreams.getDimensionAnalytics).toBe("function");
    });

    it("also exports getSemanticGroups as a named export", () => {
      expect(typeof getSemanticGroups).toBe("function");
    });

    it("also exports correlate as a named export", () => {
      expect(typeof correlate).toBe("function");
    });

    it("also exports getDimensionAnalytics as a named export", () => {
      expect(typeof getDimensionAnalytics).toBe("function");
    });
  });

  // -------------------------------------------------------------------------
  describe("getSemanticGroups", () => {
    it("calls GET /api/{org}/alerts/deduplication/semantic-groups", async () => {
      await getSemanticGroups(ORG);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${ORG}/alerts/deduplication/semantic-groups`,
        { rememberForbidden: `${ORG}/alerts/deduplication/semantic-groups` },
      );
    });

    it("forwards silentForbidden to the request config", async () => {
      await getSemanticGroups(ORG, { silentForbidden: true });

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${ORG}/alerts/deduplication/semantic-groups`,
        {
          silentForbidden: true,
          rememberForbidden: `${ORG}/alerts/deduplication/semantic-groups`,
        },
      );
    });

    it("calls GET exactly once", async () => {
      await getSemanticGroups(ORG);

      expect(mockHttpInstance.get).toHaveBeenCalledTimes(1);
    });

    it("resolves with the http().get response", async () => {
      const expected = { data: [{ id: "host" }] };
      mockHttpInstance.get.mockResolvedValue(expected);

      await expect(getSemanticGroups(ORG)).resolves.toBe(expected);
    });

    it("propagates rejection from http().get", async () => {
      mockHttpInstance.get.mockRejectedValue(new Error("not found"));

      await expect(getSemanticGroups(ORG)).rejects.toThrow("not found");
    });

    it.each([
      ["locked", 0],
      ["enabled", 1],
      ["hidden", 1],
    ])("a %s alerts license makes %i request(s)", async (state, calls) => {
      const original = store.state.zoConfig;
      store.state.zoConfig = { ...original, features: { alerts: state } };
      try {
        const result = await getSemanticGroups(ORG);
        expect(mockHttpInstance.get).toHaveBeenCalledTimes(calls);
        if (!calls) expect(result).toEqual({ data: [] });
      } finally {
        store.state.zoConfig = original;
      }
    });

    it("works when called via the default export", async () => {
      await serviceStreams.getSemanticGroups(ORG);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${ORG}/alerts/deduplication/semantic-groups`,
        { rememberForbidden: `${ORG}/alerts/deduplication/semantic-groups` },
      );
    });
  });

  // -------------------------------------------------------------------------
  describe("correlate", () => {
    const request = {
      source_stream: "my-stream",
      source_type: "logs",
      available_dimensions: { cluster: "prod", namespace: "default" },
    };

    it("calls POST /api/{org}/service_streams/_correlate with the caller's signal", () => {
      const { signal } = new AbortController();
      correlate(ORG, request, signal);

      expect(mockHttpInstance.post).toHaveBeenCalledWith(
        `/api/${ORG}/service_streams/_correlate`,
        request,
        { signal },
      );
    });

    it("calls POST exactly once", () => {
      correlate(ORG, request);

      expect(mockHttpInstance.post).toHaveBeenCalledTimes(1);
    });

    it("passes the full request body verbatim", () => {
      const body = {
        source_stream: "traces-stream",
        source_type: "traces",
        available_dimensions: { pod: "my-pod-123" },
      };
      correlate(ORG, body);

      expect(mockHttpInstance.post).toHaveBeenCalledWith(
        `/api/${ORG}/service_streams/_correlate`,
        body,
        { signal: undefined },
      );
    });

    it("returns the promise from http().post", () => {
      const expected = Promise.resolve({ data: {} });
      mockHttpInstance.post.mockReturnValue(expected);

      const result = correlate(ORG, request);

      expect(result).toBe(expected);
    });

    it("propagates rejection from http().post", async () => {
      mockHttpInstance.post.mockRejectedValue(new Error("bad request"));

      await expect(correlate(ORG, request)).rejects.toThrow("bad request");
    });

    it("works when called via the default export", () => {
      serviceStreams.correlate(ORG, request);

      expect(mockHttpInstance.post).toHaveBeenCalledWith(
        `/api/${ORG}/service_streams/_correlate`,
        request,
        { signal: undefined },
      );
    });
  });

  // -------------------------------------------------------------------------
  describe("getDimensionAnalytics", () => {
    it("calls GET /api/{org}/service_streams/_analytics", () => {
      getDimensionAnalytics(ORG);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(`/api/${ORG}/service_streams/_analytics`);
    });

    it("calls GET exactly once", () => {
      getDimensionAnalytics(ORG);

      expect(mockHttpInstance.get).toHaveBeenCalledTimes(1);
    });

    it("returns the promise from http().get", () => {
      const expected = Promise.resolve({ data: {} });
      mockHttpInstance.get.mockReturnValue(expected);

      const result = getDimensionAnalytics(ORG);

      expect(result).toBe(expected);
    });

    it("propagates rejection from http().get", async () => {
      mockHttpInstance.get.mockRejectedValue(new Error("server error"));

      await expect(getDimensionAnalytics(ORG)).rejects.toThrow("server error");
    });

    it("works when called via the default export", () => {
      serviceStreams.getDimensionAnalytics(ORG);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(`/api/${ORG}/service_streams/_analytics`);
    });
  });

  // -------------------------------------------------------------------------
  describe("org_identifier scoping", () => {
    it("getSemanticGroups uses the provided org in the URL", async () => {
      await getSemanticGroups("acme-corp");

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        "/api/acme-corp/alerts/deduplication/semantic-groups",
        { rememberForbidden: "acme-corp/alerts/deduplication/semantic-groups" },
      );
    });

    it("correlate uses the provided org in the URL", () => {
      const req = {
        source_stream: "s",
        source_type: "logs",
        available_dimensions: {},
      };
      correlate("acme-corp", req);

      expect(mockHttpInstance.post).toHaveBeenCalledWith(
        "/api/acme-corp/service_streams/_correlate",
        req,
        { signal: undefined },
      );
    });

    it("getDimensionAnalytics uses the provided org in the URL", () => {
      getDimensionAnalytics("acme-corp");

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        "/api/acme-corp/service_streams/_analytics",
      );
    });
  });

  // -------------------------------------------------------------------------
  describe("buildChipDimensionsFromFilters", () => {
    it("dedups same-group fields by declaration order, not alphabetically (F30)", () => {
      const response: CorrelationResponse = {
        service_name: "svc",
        matched_dimensions: {},
        additional_dimensions: {},
        related_streams: {
          logs: [
            {
              stream_name: "app_logs",
              stream_type: "logs",
              // "z_namespace" is declared FIRST in the group but sorts LAST
              // alphabetically — the backend picks declaration order.
              filters: { z_namespace: "prod", a_namespace_alias: "prod" },
            } as any,
          ],
          traces: [],
          metrics: [],
          profiles: [],
        },
      };
      const groups: FieldAlias[] = [
        {
          id: "k8s-namespace",
          display: "Namespace",
          fields: ["z_namespace", "a_namespace_alias"],
        } as any,
      ];

      const chips = buildChipDimensionsFromFilters(response, groups);

      expect(chips).toEqual({ z_namespace: "prod" });
    });

    const namespaceGroup = {
      id: "k8s-namespace",
      display: "K8s Namespace",
      fields: ["namespace", "k8s_namespace_name"],
    };
    const clusterGroup = {
      id: "k8s-cluster",
      display: "K8s Cluster",
      fields: ["k8s_cluster", "cluster"],
    };
    const sharedGroups = [
      { id: "service-namespace", display: "Service Namespace", fields: ["namespace"] },
      namespaceGroup,
      clusterGroup,
    ] as FieldAlias[];
    // An earlier custom group lists a raw field spelled like the later group's id.
    const collidingGroups = [
      { id: "team", display: "Team", fields: ["namespace", "k8s-namespace"] },
      namespaceGroup,
      clusterGroup,
    ] as FieldAlias[];
    // An earlier group's id is spelled like a raw field a later group owns.
    const shadowedGroups = [
      { id: "team", display: "Team", fields: ["owner_team"] },
      namespaceGroup,
      clusterGroup,
      { id: "org-unit", display: "Org Unit", fields: ["team"] },
    ] as FieldAlias[];
    const logFilters = { namespace: "test", cluster: "dev" };
    const metricStream = {
      stream_name: "m",
      stream_type: "metrics",
      filters: { k8s_namespace_name: "test", k8s_cluster: "dev" },
    };

    it.each([
      {
        name: "a shared field goes to the group the server matched with that value",
        groups: sharedGroups,
        matched: { "k8s-namespace": "test" },
        extra: {},
        logsFirst: true,
        expected: { namespace: "K8s Namespace test", k8s_cluster: "K8s Cluster dev" },
      },
      {
        name: "the matched group wins whatever the response order",
        groups: sharedGroups,
        matched: { "k8s-namespace": "test" },
        extra: {},
        logsFirst: false,
        expected: { namespace: "K8s Namespace test", k8s_cluster: "K8s Cluster dev" },
      },
      {
        name: "with no matching value a shared field stays with the first group listing it",
        groups: sharedGroups,
        matched: { "k8s-namespace": "other" },
        extra: {},
        logsFirst: true,
        expected: {
          namespace: "Service Namespace test",
          k8s_namespace_name: "K8s Namespace test",
          k8s_cluster: "K8s Cluster dev",
        },
      },
      {
        name: "a group id spelled like another group's field neither relabels nor overwrites a chip",
        groups: collidingGroups,
        matched: { "k8s-namespace": "test" },
        extra: { "k8s-namespace": "eng" },
        logsFirst: true,
        expected: {
          namespace: "K8s Namespace test",
          "k8s-namespace": "Team eng",
          k8s_cluster: "K8s Cluster dev",
        },
      },
      {
        name: "a raw field spelled like an earlier group's id goes by the group that owns it",
        groups: shadowedGroups,
        matched: { "k8s-namespace": "test" },
        extra: { team: "eng" },
        logsFirst: true,
        expected: {
          namespace: "K8s Namespace test",
          team: "Org Unit eng",
          k8s_cluster: "K8s Cluster dev",
        },
      },
      {
        name: "an alert stream's own scope stays out of the chips",
        groups: [...sharedGroups, { id: "state", display: "State", fields: ["state"] }],
        matched: { "k8s-namespace": "test" },
        extra: {},
        logsFirst: true,
        alerted: { state: "idle", k8s_cluster: "dev" },
        expected: { namespace: "K8s Namespace test", k8s_cluster: "K8s Cluster dev" },
      },
    ])("$name", ({ groups, matched, extra, logsFirst, alerted, expected }) => {
      const metrics = [{ ...metricStream }] as any[];
      if (alerted)
        metrics.unshift({
          stream_name: "cpu",
          stream_type: "metrics",
          filters: alerted,
          alerts: [{ id: "a", name: "cpu", query_type: "promql" }],
        });
      const logs = [
        { stream_name: "l", stream_type: "logs", filters: { ...logFilters, ...extra } },
      ] as any[];
      const response = {
        service_name: "svc",
        matched_dimensions: matched,
        additional_dimensions: {},
        related_streams: logsFirst
          ? { logs, traces: [], metrics, profiles: [] }
          : { logs: [], traces: [], metrics: [...metrics, ...logs], profiles: [] },
      } as CorrelationResponse;

      const readers = groupsForChips(groups, chipDimensionGroups(response, groups));
      const chips = Object.entries(buildChipDimensionsFromFilters(response, groups)).map(
        ([key, value]) => [key, `${correlatedByLabel(key, readers)} ${value}`],
      );
      expect(Object.fromEntries(chips)).toEqual(expected);
    });
  });
});
