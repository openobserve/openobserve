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

import { describe, it, expect } from "vitest";
import {
  formatNumber,
  formatLatency,
  generateEdgeTooltipContent,
  findIncomingEdgeForNode,
  generatePatternNodeTooltipContent,
} from "./treeTooltipHelpers";

describe("treeTooltipHelpers", () => {
  describe("formatNumber", () => {
    it("should format millions with M suffix", () => {
      expect(formatNumber(5500000)).toBe("5.5M");
      expect(formatNumber(1234567)).toBe("1.2M");
    });

    it("should format thousands with K suffix", () => {
      expect(formatNumber(5500)).toBe("5.5K");
      expect(formatNumber(1234)).toBe("1.2K");
    });

    it("should return string for numbers < 1000", () => {
      expect(formatNumber(999)).toBe("999");
      expect(formatNumber(42)).toBe("42");
      expect(formatNumber(0)).toBe("0");
    });
  });

  describe("formatLatency", () => {
    it("should return N/A for zero or undefined", () => {
      expect(formatLatency(0)).toBe("N/A");
      expect(formatLatency(null as any)).toBe("N/A");
      expect(formatLatency(undefined as any)).toBe("N/A");
    });

    it("should format nanoseconds to milliseconds", () => {
      expect(formatLatency(4200000)).toBe("4.20ms");
      expect(formatLatency(180000000)).toBe("180.00ms");
    });

    it("should format to seconds for large values", () => {
      expect(formatLatency(3050000000)).toBe("3.05s");
      expect(formatLatency(10000000000)).toBe("10.00s");
    });
  });

  describe("generateEdgeTooltipContent", () => {
    it("should generate correct HTML for edge tooltip with latencies", () => {
      const html = generateEdgeTooltipContent(3100000, 12000, 0.39, 4200000, 18000000, 45000000);

      expect(html).toContain("<strong>Requests:</strong> 3.1M");
      expect(html).toContain("<strong>Errors:</strong> 12000 (0.39%)");
      expect(html).toContain("<strong>P50:</strong> 4.20ms");
      expect(html).toContain("<strong>P95:</strong> 18.00ms");
      expect(html).toContain("<strong>P99:</strong> 45.00ms");
    });

    it("should handle N/A latencies", () => {
      const html = generateEdgeTooltipContent(1000, 10, 1.0, 0, 0, 0);

      expect(html).toContain("<strong>P50:</strong> N/A");
      expect(html).toContain("<strong>P95:</strong> N/A");
      expect(html).toContain("<strong>P99:</strong> N/A");
    });

    it("should format latencies in seconds for large values", () => {
      const html = generateEdgeTooltipContent(1000, 0, 0, 3050000000, 5000000000, 10000000000);

      expect(html).toContain("<strong>P50:</strong> 3.05s");
      expect(html).toContain("<strong>P95:</strong> 5.00s");
      expect(html).toContain("<strong>P99:</strong> 10.00s");
    });
  });

  describe("findIncomingEdgeForNode", () => {
    const edges = [
      { from: "api-gateway", to: "user-service", total_requests: 5500000 },
      { from: "user-service", to: "database", total_requests: 2700000 },
      { from: null, to: "api-gateway", total_requests: 8800000 },
    ];

    it("should find edge by exact parent and child match", () => {
      const edge = findIncomingEdgeForNode("user-service", "api-gateway", edges);

      expect(edge).toBeTruthy();
      expect(edge.total_requests).toBe(5500000);
    });

    it("should find edge for entry-point service with null parent", () => {
      const edge = findIncomingEdgeForNode("api-gateway", "", edges);

      expect(edge).toBeTruthy();
      expect(edge.total_requests).toBe(8800000);
    });

    it("should return fallback edge when no parent provided", () => {
      const edge = findIncomingEdgeForNode("user-service", undefined, edges);

      // Falls back to any edge to the node
      expect(edge).toBeTruthy();
      expect(edge.to).toBe("user-service");
    });

    it("should fallback to any edge to node if exact match fails", () => {
      const edge = findIncomingEdgeForNode("database", "different-parent", edges);

      // Should find the edge from user-service as fallback
      expect(edge).toBeTruthy();
      expect(edge.from).toBe("user-service");
    });

    it("should return null when node has no incoming edges", () => {
      const edge = findIncomingEdgeForNode("non-existent", "any-parent", edges);

      expect(edge).toBeNull();
    });
  });

  describe("generatePatternNodeTooltipContent", () => {
    it("should show the full service name as the tooltip header", () => {
      const result = generatePatternNodeTooltipContent({
        serviceName: "oteldemo.RecommendationService",
        count: 3,
        avg: 39.49,
        traceTimePercent: 27.9,
        errorCount: 0,
      });

      expect(result).toContain("oteldemo.RecommendationService");
      expect(result).toContain("Spans:");
      expect(result).toContain("Average:");
    });

    it("should fall back to the path signature when service name is missing", () => {
      const result = generatePatternNodeTooltipContent({
        pathSignature: "frontend→recommendation",
        count: 1,
        avg: 1.5,
        traceTimePercent: 10,
      });

      expect(result).toContain("frontend→recommendation");
    });

    it("should escape HTML in the service name", () => {
      const result = generatePatternNodeTooltipContent({
        serviceName: "<img src=x onerror=alert(1)>",
        count: 1,
        avg: 0,
        traceTimePercent: 0,
      });

      expect(result).not.toContain("<img");
      expect(result).toContain("&lt;img");
    });

    it("should return empty string when metadata is missing", () => {
      expect(generatePatternNodeTooltipContent(null)).toBe("");
      expect(generatePatternNodeTooltipContent(undefined)).toBe("");
    });
  });

  describe("Edge cases", () => {
    it("should handle formatNumber with decimal values", () => {
      expect(formatNumber(1234.56)).toBe("1.2K");
      expect(formatNumber(1234567.89)).toBe("1.2M");
    });

    it("should handle formatLatency with very small values", () => {
      expect(formatLatency(100)).toBe("0.00ms");
      expect(formatLatency(1000)).toBe("0.00ms");
    });

    it("should handle formatLatency with exact second boundaries", () => {
      expect(formatLatency(1000000000)).toBe("1.00s");
      expect(formatLatency(999999999)).toBe("1000.00ms");
    });

    it("should find edges with null from field", () => {
      const edges = [{ from: null, to: "entry", total_requests: 1000 }];
      const edge = findIncomingEdgeForNode("entry", "", edges);
      expect(edge).toBeTruthy();
      expect(edge.from).toBeNull();
    });

    it("should generate edge tooltip with zero error rate", () => {
      const html = generateEdgeTooltipContent(5000, 0, 0, 1000000, 2000000, 3000000);
      expect(html).toContain("(0.00%)");
    });

    it("should handle formatNumber with exactly 1000", () => {
      expect(formatNumber(1000)).toBe("1.0K");
    });

    it("should handle formatNumber with exactly 1000000", () => {
      expect(formatNumber(1000000)).toBe("1.0M");
    });

    it("should find correct edge when multiple edges exist to same node", () => {
      const edges = [
        { from: "service-a", to: "database", total_requests: 1000 },
        { from: "service-b", to: "database", total_requests: 2000 },
      ];
      const edge = findIncomingEdgeForNode("database", "service-b", edges);
      expect(edge.total_requests).toBe(2000);
    });
  });
});
