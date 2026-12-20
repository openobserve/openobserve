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

// @vitest-environment jsdom

// ---------------------------------------------------------------------------
// All vi.mock() calls MUST precede imports.
// ---------------------------------------------------------------------------

// Use vi.hoisted() so mock fn references are initialised before vi.mock
// factories are evaluated (vi.mock is hoisted before all other top-level code).
const {
  mockGetSemanticGroups,
  mockCorrelate,
  mockGetIdentityConfig,
  mockExtractSemanticDimensions,
  mockGenerateCorrelationQueries,
  mockFindMatchingService,
  mockFilterDimensionsForCorrelation,
} = vi.hoisted(() => ({
  mockGetSemanticGroups: vi.fn(),
  mockCorrelate: vi.fn(),
  mockGetIdentityConfig: vi.fn(),
  mockExtractSemanticDimensions: vi.fn(),
  mockGenerateCorrelationQueries: vi.fn(),
  mockFindMatchingService: vi.fn(),
  mockFilterDimensionsForCorrelation: vi.fn(),
}));

const mockZoConfig = vi.hoisted(() => ({ features: {} as Record<string, string> }));
vi.mock("vuex", () => ({
  useStore: vi.fn(() => ({
    state: {
      selectedOrganization: { identifier: "test-org" },
      zoConfig: mockZoConfig,
    },
  })),
}));

vi.mock("@/services/service_streams", () => ({
  default: {
    getSemanticGroups: mockGetSemanticGroups,
    correlate: mockCorrelate,
    getIdentityConfig: mockGetIdentityConfig,
  },
}));

vi.mock("@/utils/telemetryCorrelation", () => ({
  extractSemanticDimensions: mockExtractSemanticDimensions,
  generateCorrelationQueries: mockGenerateCorrelationQueries,
  findMatchingService: mockFindMatchingService,
  filterDimensionsForCorrelation: mockFilterDimensionsForCorrelation,
}));

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

import { flushPromises } from "@vue/test-utils";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { useServiceCorrelation, clearSemanticGroupsCaches } from "./useServiceCorrelation";
import { queryClient } from "@/composables/query/queryClient";
import { serviceStreamKeys } from "@/services/service_streams.querykeys";
import { clearCorrelationAnswers } from "@/utils/identityConfig";

// ---------------------------------------------------------------------------
// Shared test data
// ---------------------------------------------------------------------------

const MOCK_GROUPS = [
  {
    group_name: "http",
    fields: [{ field_name: "service_name" }, { field_name: "http_method" }],
  },
];

const MOCK_CORRELATION_RESPONSE = {
  service_name: "api-service",
  matched_dimensions: { service_name: "api-service" },
  related_streams: {
    logs: [{ stream_name: "default", filters: {} }],
    traces: [{ stream_name: "traces", filters: {} }],
    metrics: [],
    profiles: [],
  },
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("useServiceCorrelation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset the module-level global cache between every test via the
    // clearAllCaches() method exposed by the composable.
    const { clearAllCaches } = useServiceCorrelation();
    clearAllCaches();

    // Set up default mock implementations
    mockGetIdentityConfig.mockResolvedValue({
      data: { sets: [], tracked_alias_ids: [] },
    });
    mockFilterDimensionsForCorrelation.mockReturnValue({});
  });

  // ─── Return value structure ───────────────────────────────────────────────

  describe("return value structure", () => {
    it("returns all expected properties and methods", () => {
      const result = useServiceCorrelation();
      expect(result).toHaveProperty("error");
      expect(result).toHaveProperty("semanticGroups");
      expect(result).toHaveProperty("findRelatedTelemetry");
      expect(result).toHaveProperty("loadSemanticGroups");
      expect(result).toHaveProperty("clearCache");
      expect(result).toHaveProperty("clearAllCaches");
      expect(result).toHaveProperty("isCorrelationAvailable");
    });

    it("error starts as null", () => {
      const { error } = useServiceCorrelation();
      expect(error.value).toBeNull();
    });

    it("semanticGroups computed starts as empty array", () => {
      const { semanticGroups } = useServiceCorrelation();
      expect(semanticGroups.value).toEqual([]);
    });
  });

  // ─── loadSemanticGroups ───────────────────────────────────────────────────

  describe("loadSemanticGroups", () => {
    it("calls the API and returns the result on first call", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      const { loadSemanticGroups } = useServiceCorrelation();

      const result = await loadSemanticGroups();

      expect(mockGetSemanticGroups).toHaveBeenCalledWith("test-org");
      expect(result).toEqual(MOCK_GROUPS);
    });

    it("returns cached data on the second call without hitting the API again", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      const { loadSemanticGroups } = useServiceCorrelation();

      await loadSemanticGroups();
      await loadSemanticGroups();

      expect(mockGetSemanticGroups).toHaveBeenCalledTimes(1);
    });

    it("returns empty array and sets error.value when API throws", async () => {
      mockGetSemanticGroups.mockRejectedValue(new Error("network error"));
      const { loadSemanticGroups, error } = useServiceCorrelation();

      const result = await loadSemanticGroups();

      expect(result).toEqual([]);
      expect(error.value).toContain("Failed to load semantic groups");
    });

    it("updates semanticGroups computed after a successful load", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      const { loadSemanticGroups, semanticGroups } = useServiceCorrelation();

      await loadSemanticGroups();

      expect(semanticGroups.value).toEqual(MOCK_GROUPS);
    });
  });

  // ─── clearCache ───────────────────────────────────────────────────────────

  describe("clearCache", () => {
    it("forces a fresh API call after clearing the cache for the current org", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      const { loadSemanticGroups, clearCache } = useServiceCorrelation();

      await loadSemanticGroups(); // prime cache
      clearCache();
      await loadSemanticGroups(); // should hit API again

      expect(mockGetSemanticGroups).toHaveBeenCalledTimes(2);
    });
  });

  // ─── clearAllCaches ───────────────────────────────────────────────────────

  describe("clearAllCaches", () => {
    it("forces a fresh API call after clearing all caches", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      const { loadSemanticGroups, clearAllCaches } = useServiceCorrelation();

      await loadSemanticGroups();
      clearAllCaches();
      await loadSemanticGroups();

      expect(mockGetSemanticGroups).toHaveBeenCalledTimes(2);
    });

    it("resets semanticGroups computed to empty array", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      const { loadSemanticGroups, clearAllCaches, semanticGroups } = useServiceCorrelation();

      await loadSemanticGroups();
      clearAllCaches();

      expect(semanticGroups.value).toEqual([]);
    });
  });

  // ─── isCorrelationAvailable ───────────────────────────────────────────────

  describe("isCorrelationAvailable", () => {
    it("returns true when semantic groups are loaded", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      const { isCorrelationAvailable } = useServiceCorrelation();

      const result = await isCorrelationAvailable();
      expect(result).toBe(true);
    });

    it("returns false when semantic groups are empty", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: [] });
      const { isCorrelationAvailable } = useServiceCorrelation();

      const result = await isCorrelationAvailable();
      expect(result).toBe(false);
    });

    it("returns false when the API call fails", async () => {
      mockGetSemanticGroups.mockRejectedValue(new Error("API down"));
      const { isCorrelationAvailable } = useServiceCorrelation();

      const result = await isCorrelationAvailable();
      expect(result).toBe(false);
    });
  });

  // ─── findRelatedTelemetry ─────────────────────────────────────────────────

  describe("findRelatedTelemetry", () => {
    const mockContext = { service_name: "api-service", http_method: "GET" };

    it("returns null and sets error when currentStream is not provided", async () => {
      const { findRelatedTelemetry, error } = useServiceCorrelation();

      const result = await findRelatedTelemetry(mockContext as any, "logs");

      expect(result).toBeNull();
      expect(error.value).toContain("Stream name is required");
    });

    it("returns null and sets error when no semantic groups are available", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: [] });
      const { findRelatedTelemetry, error } = useServiceCorrelation();

      const result = await findRelatedTelemetry(mockContext as any, "logs", 5, "my-stream");

      expect(result).toBeNull();
      expect(error.value).toContain("No semantic groups available");
    });

    it("returns null and sets error when extractSemanticDimensions returns empty", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      mockExtractSemanticDimensions.mockReturnValue({});
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const { findRelatedTelemetry, error } = useServiceCorrelation();

      const result = await findRelatedTelemetry(mockContext as any, "logs", 5, "my-stream");

      expect(result).toBeNull();
      expect(error.value).toContain("No recognizable dimensions");
      expect(consoleError).not.toHaveBeenCalled();
      consoleError.mockRestore();
    });

    it("calls the correlate API and returns a result on success", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      mockExtractSemanticDimensions.mockReturnValue({ service_name: "api-service" });
      mockFilterDimensionsForCorrelation.mockReturnValue({ service_name: "api-service" });
      mockCorrelate.mockResolvedValue({ data: MOCK_CORRELATION_RESPONSE });
      mockGenerateCorrelationQueries.mockReturnValue({ logs: [], traces: [], metrics: [] });

      const { findRelatedTelemetry } = useServiceCorrelation();

      const result = await findRelatedTelemetry(mockContext as any, "logs", 5, "default");

      expect(mockCorrelate).toHaveBeenCalledWith(
        "test-org",
        expect.objectContaining({
          source_stream: "default",
          source_type: "logs",
          available_dimensions: { service_name: "api-service" },
        }),
        expect.any(AbortSignal),
      );
      expect(result).not.toBeNull();
      expect(result!.service.service_name).toBe("api-service");
    });

    it("sends tracked dimensions as available_dimensions and every record dimension as source_dimensions", async () => {
      const record = {
        "k8s-cluster": "c1",
        service: "openobserve",
        "k8s-pod-name": "o2-querier-0",
        host: "node-1",
        rack: "r12",
      };
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      mockExtractSemanticDimensions.mockReturnValue(record);
      mockFilterDimensionsForCorrelation.mockReturnValue({ service: "openobserve" });
      mockCorrelate.mockResolvedValue({ data: MOCK_CORRELATION_RESPONSE });
      mockGenerateCorrelationQueries.mockReturnValue({ logs: [], traces: [], metrics: [] });

      await useServiceCorrelation().findRelatedTelemetry(mockContext as any, "logs", 5, "default", {
        start: 100,
        end: 200,
      });

      expect(mockCorrelate).toHaveBeenCalledWith(
        "test-org",
        {
          source_stream: "default",
          source_type: "logs",
          available_dimensions: { service: "openobserve" },
          source_dimensions: record,
          resolve_from_source: true,
          start_time: 100,
          end_time: 200,
        },
        expect.any(AbortSignal),
      );
    });

    it("makes no identity-config or correlate call when correlation is license-locked", async () => {
      mockZoConfig.features = { correlation: "locked" };
      try {
        mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
        const { findRelatedTelemetry } = useServiceCorrelation();
        expect(await findRelatedTelemetry(mockContext as any, "logs", 5, "default")).toBeNull();
        expect(mockGetIdentityConfig).not.toHaveBeenCalled();
        expect(mockCorrelate).not.toHaveBeenCalled();
      } finally {
        mockZoConfig.features = {};
      }
    });

    it("shares one lookup per record and window until a config save or reset drops it", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      mockExtractSemanticDimensions.mockReturnValue({ service: "api" });
      mockCorrelate.mockResolvedValue({ data: MOCK_CORRELATION_RESPONSE });
      const now = Date.now() * 1000;
      const find = (end = now) =>
        useServiceCorrelation().findRelatedTelemetry(mockContext as any, "traces", 5, "default", {
          start: now - 600_000_000,
          end,
        });

      await Promise.all([find(), find()]);
      await find();
      await find(now + 1000);
      const ends = mockCorrelate.mock.calls.map(([, request]) => request.end_time);
      expect(ends).toEqual([now, now + 1000]);

      await queryClient.invalidateQueries({ queryKey: serviceStreamKeys.all("test-org") });
      let answerOld: (v: unknown) => void = () => {};
      mockCorrelate.mockReturnValueOnce(new Promise((resolve) => (answerOld = resolve)));
      const running = find();
      await vi.waitFor(() => expect(mockCorrelate).toHaveBeenCalledTimes(3));
      clearCorrelationAnswers("test-org");
      answerOld({ data: MOCK_CORRELATION_RESPONSE });
      await running;
      await find();
      expect(mockCorrelate).toHaveBeenCalledTimes(4);
    });

    it("looks for the service by name alone when the record and place match nothing", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      const record = { service: "api", "k8s-cluster": "prod" };
      mockExtractSemanticDimensions.mockReturnValue(record);
      mockFilterDimensionsForCorrelation.mockReturnValue({ "k8s-cluster": "prod" });
      mockCorrelate
        .mockResolvedValueOnce({ data: null })
        .mockResolvedValueOnce({ data: MOCK_CORRELATION_RESPONSE });
      mockGenerateCorrelationQueries.mockReturnValue({ logs: [], traces: [], metrics: [] });

      const place = { "k8s-cluster": "prod-eu" };
      const result = await useServiceCorrelation().findRelatedTelemetry(
        mockContext as any,
        "traces",
        5,
        "by-name",
        undefined,
        { place, orByName: true },
      );

      // Only the request names the chosen place, so the server matches it in any case.
      const asked = mockCorrelate.mock.calls.map(([, request]) => [
        request.available_dimensions,
        request.source_dimensions,
      ]);
      expect(asked).toEqual([
        [place, { service: "api" }],
        [{ service: "api", ...place }, { service: "api" }],
      ]);
      expect(result!.byName).toBe(true);
    });

    it("flags noMatch (not error) when correlate API returns null", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      mockExtractSemanticDimensions.mockReturnValue({ service_name: "api-service" });
      mockCorrelate.mockResolvedValue({ data: null });

      const { findRelatedTelemetry, error, noMatch } = useServiceCorrelation();

      const result = await findRelatedTelemetry(mockContext as any, "logs", 5, "default");

      // F28: 200-null is a successful no-match, not an error.
      expect(result).toBeNull();
      expect(noMatch.value).toBe(true);
      expect(error.value).toBeNull();
    });

    it("cancels a data check only for the caller that aborts; another caller of the same check still gets its answer", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      mockExtractSemanticDimensions.mockReturnValue({ service_name: "api-service" });
      mockFilterDimensionsForCorrelation.mockReturnValue({ service_name: "api-service" });
      const answers: (() => void)[] = [];
      mockCorrelate.mockImplementation(
        (_org: string, _request: unknown, signal: AbortSignal) =>
          new Promise((resolve, reject) => {
            answers.push(() => resolve({ data: MOCK_CORRELATION_RESPONSE }));
            signal.addEventListener("abort", () => reject(new Error("canceled")));
          }),
      );
      const check = (signal: AbortSignal) => {
        const caller = useServiceCorrelation();
        const checked = caller.findRelatedTelemetry(
          mockContext as any,
          "logs",
          5,
          "default",
          { start: 300, end: 400 },
          { checkData: true, checkStreams: ["shared_cpu"], signal },
        );
        return { checked, error: caller.error };
      };
      const leaving = new AbortController();
      const staying = new AbortController();
      const left = check(leaving.signal);
      const stayed = check(staying.signal);
      await flushPromises();

      leaving.abort();
      await expect(left.checked).rejects.toThrow();
      answers.forEach((answer) => answer());
      await expect(stayed.checked).resolves.not.toBeNull();
      expect(left.error.value).toBeNull();
      expect(stayed.error.value).toBeNull();
      mockCorrelate.mockReset();
    });

    it("sets enterprise feature error message for 403 response", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      mockExtractSemanticDimensions.mockReturnValue({ service_name: "api-service" });
      mockCorrelate.mockRejectedValue({ response: { status: 403 } });

      const { findRelatedTelemetry, error } = useServiceCorrelation();

      const result = await findRelatedTelemetry(mockContext as any, "logs", 5, "default");

      expect(result).toBeNull();
      expect(error.value).toContain("enterprise feature");
    });

    it("sets a distinct (non-no-match) error message for a genuine 404 response", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      mockExtractSemanticDimensions.mockReturnValue({ service_name: "api-service" });
      mockCorrelate.mockRejectedValue({ response: { status: 404 } });

      const { findRelatedTelemetry, error, noMatch } = useServiceCorrelation();

      const result = await findRelatedTelemetry(mockContext as any, "logs", 5, "default");

      // F28: the backend signals no-match with 200-null, never 404 — a real
      // 404 must not be aliased to "no matching service".
      expect(result).toBeNull();
      expect(noMatch.value).toBe(false);
      expect(error.value).toContain("Correlation service not found");
    });

    it("includes correlationData in the returned result", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      mockExtractSemanticDimensions.mockReturnValue({ service_name: "api-service" });
      mockFilterDimensionsForCorrelation.mockReturnValue({ service_name: "api-service" });
      mockCorrelate.mockResolvedValue({ data: MOCK_CORRELATION_RESPONSE });
      mockGenerateCorrelationQueries.mockReturnValue({ logs: [], traces: [], metrics: [] });

      const { findRelatedTelemetry } = useServiceCorrelation();

      const result = await findRelatedTelemetry(mockContext as any, "traces", 5, "traces");

      expect(result!.correlationData).toEqual(MOCK_CORRELATION_RESPONSE);
    });
  });

  // ─── semanticGroups computed ──────────────────────────────────────────────

  describe("semanticGroups computed", () => {
    it("reflects groups for the current org after loading", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      const { loadSemanticGroups, semanticGroups } = useServiceCorrelation();

      await loadSemanticGroups();

      expect(semanticGroups.value).toEqual(MOCK_GROUPS);
    });

    it("returns empty array when nothing has been loaded yet", () => {
      const { semanticGroups } = useServiceCorrelation();
      expect(semanticGroups.value).toEqual([]);
    });
  });

  // ─── clearSemanticGroupsCaches (standalone export) ────────────────────────

  describe("clearSemanticGroupsCaches (standalone export)", () => {
    it("is exported and is a function", () => {
      expect(typeof clearSemanticGroupsCaches).toBe("function");
    });

    it("clears all caches so the next loadSemanticGroups call hits the API", async () => {
      mockGetSemanticGroups.mockResolvedValue({ data: MOCK_GROUPS });
      const { loadSemanticGroups } = useServiceCorrelation();

      await loadSemanticGroups(); // prime cache
      clearSemanticGroupsCaches();
      await loadSemanticGroups(); // should hit API again

      expect(mockGetSemanticGroups).toHaveBeenCalledTimes(2);
    });
  });
});
