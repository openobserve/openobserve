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

import { escapeHtml } from "@/utils/html";
import { gt, raw } from "@/types/i18n";

/**
 * Helper functions for tree view custom tooltips
 */

/**
 * Emphasise a metric label. The markup lives here rather than in the message so
 * the translations stay plain text.
 */
const bold = (value: string) => `<strong>${value}</strong>`;

/**
 * Format large numbers with K/M notation
 */
export const formatNumber = (n: number): string => {
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return String(n);
};

/**
 * Format latency from nanoseconds to human-readable string
 */
export const formatLatency = (ns: number): string => {
  if (!ns) return raw("N/A");
  const ms = ns / 1e6;
  return ms >= 1000 ? (ms / 1000).toFixed(2) + "s" : ms.toFixed(2) + "ms";
};

/**
 * Generate edge tooltip HTML content
 */
export const generateEdgeTooltipContent = (
  total: number,
  failed: number,
  errorRate: number,
  p50Ns: number,
  p95Ns: number,
  p99Ns: number,
): string => {
  return `
    ${bold(gt("traces.graphTooltip.requestsLabel"))} ${formatNumber(total)}<br/>
    ${bold(gt("traces.graphTooltip.errorsLabel"))} ${failed} (${errorRate.toFixed(2)}%)<br/>
    ${bold(gt("traces.graphTooltip.p50Label"))} ${formatLatency(p50Ns)}<br/>
    ${bold(gt("traces.graphTooltip.p95Label"))} ${formatLatency(p95Ns)}<br/>
    ${bold(gt("traces.graphTooltip.p99Label"))} ${formatLatency(p99Ns)}
  `;
};

/**
 * Find incoming edge data for a node in tree view
 */
export const findIncomingEdgeForNode = (
  nodeName: string,
  parentName: string | undefined,
  edges: any[],
): any | null => {
  // Handle entry-point nodes (no parent or empty parent name)
  if (!parentName || parentName === "") {
    const edge = edges.find((e: any) => e.from === null && e.to === nodeName);
    if (edge) return edge;
    // Fallback to any edge to this node
    return edges.find((e: any) => e.to === nodeName) || null;
  }

  // Try exact match first
  const edge = edges.find((e: any) => e.from === parentName && e.to === nodeName);

  if (edge) return edge;

  // Fallback: find any edge to this node
  return edges.find((e: any) => e.to === nodeName) || null;
};

/**
 * Generate service node tooltip content (for ServiceGraph)
 */
export const generateServiceNodeTooltipContent = (metadata: any): string => {
  if (!metadata) return "";

  const requests = metadata.requests || 0;
  const errors = metadata.errors || 0;
  const errorRate = metadata.errorRate || 0;

  return `
    <div class="tree-tooltip">
      <div class="tooltip-header">${escapeHtml(metadata.serviceName || gt("traces.unknownService"))}</div>
      <div class="tooltip-metrics">
        <div>${gt("traces.graphTooltip.requests", { value: formatNumber(requests) })}</div>
        <div>${gt("traces.graphTooltip.errors", { value: formatNumber(errors) })}</div>
        <div>${gt("traces.graphTooltip.errorRate", { value: errorRate.toFixed(1) })}</div>
      </div>
    </div>
  `;
};

/**
 * Generate pattern node tooltip content (for TraceDetails patterns)
 */
export const generatePatternNodeTooltipContent = (metadata: any): string => {
  if (!metadata) return "";
  const {
    serviceName,
    pathSignature = gt("traces.unknownPattern"),
    count = 1,
    avg = 0,
    traceTimePercent = 0,
  } = metadata;

  return `
    <div class="flex flex-col gap-0.5">
      <div class="font-semibold pb-1 text-left">${escapeHtml(serviceName || pathSignature)}</div>
      <div class="flex justify-between gap-3">
        <span class="w-12 text-left">${gt("traces.graphTooltip.spansLabel")}</span>
        <span class="font-mono text-left flex-1">${count}</span>
      </div>
      <div class="flex justify-between gap-3">
        <span class="w-12 text-left">${gt("traces.graphTooltip.averageLabel")}</span>
        <span class="font-mono text-left flex-1">${gt("traces.graphTooltip.averageOfTrace", {
          avg: avg.toFixed(2),
          percent: traceTimePercent.toFixed(1),
        })}</span>
      </div>
      <div class="flex justify-between gap-3">
        <span class="w-12 text-left">${gt("traces.graphTooltip.errorsLabel")}</span>
        <span class="font-mono text-left flex-1">${metadata.errorCount || 0}</span>
      </div>
    </div>
  `;
};
