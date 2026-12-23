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

import { type Ref } from "vue";
import type { TranslateFn } from "@/types/i18n";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import useStreams from "@/composables/useStreams";
import searchService from "@/services/search";
import { isCancelledRequest } from "@/utils/isCancelledRequest";
import {
  rumField,
  hasRumField,
  rumFieldEqualsAnySql,
  normalizeTraceId,
  traceIdLookupVariants,
} from "@/utils/rum/fields";
import { SPAN_KIND_CLIENT, SPAN_KIND_UNSPECIFIED } from "@/utils/traces/constants";
import { spanWindowUs } from "@/utils/rum/traceWindow";
import { collapseViewDocuments } from "@/utils/rum/viewDocuments";
import { sqlIn } from "@/utils/query/sqlFilterBuilder";
import { featureState } from "@/utils/featureGate";

const ACTION_PROXIMITY_MS = 10_000; // ±10s — actions beyond this are collapsed
// A browser request starts before the trace but is stamped on completion, so the tail is longer.
const BROWSER_REQUEST_LEAD_US = 60_000_000;
const BROWSER_REQUEST_LAG_US = 300_000_000;
// A page view outlives any trace started from it, so its rows are found around the request.
const PAGE_VIEW_WINDOW_US = 3_600_000_000;
/** How long the first draw of a trace waits for its browser data; a lookup is two searches in a row. */
export const BROWSER_DATA_WAIT_MS = 1_000;
/** A lookup without an answer by then ends like a failed one. */
export const BROWSER_DATA_LIMIT_MS = 120_000;

// Only a browser request can own a parent id that no span in the trace owns.
export const hasDanglingParent = (spans: any[]): boolean => {
  const ownedIds = new Set<string>();
  for (const span of spans) {
    if (span?.span_id) ownedIds.add(String(span.span_id));
  }
  for (const span of spans) {
    const parentId = span?.reference_parent_span_id;
    if (parentId && !ownedIds.has(String(parentId))) return true;
  }
  return false;
};

export default function useRumSpanBuilder(
  logStreams: Ref<string[]>,
  searchObj: any,
  t: TranslateFn,
) {
  const store = useStore();
  const router = useRouter();
  const { getStream } = useStreams(t);

  const sanitizeTraceId = (id: string): string => String(id).replace(/['"\\]/g, "");

  const getOrgId = () =>
    (router.currentRoute.value.query?.org_identifier as string) ||
    store.state.selectedOrganization.identifier;

  /**
   * Fetch view events (type = 'view') for the given view IDs.
   */
  const fetchViewEvents = async (
    viewIds: string[],
    startTime: number,
    endTime: number,
    signal?: AbortSignal,
  ): Promise<any[]> => {
    try {
      const orgId = getOrgId();
      const res = await searchService.search(
        {
          org_identifier: orgId,
          signal,
          query: {
            query: {
              // Newest first: a view is re-sent on every update and only the last
              // document carries its final time spent, so an ascending page of 10
              // dropped it for any view open longer than a few keep-alives.
              sql: `SELECT * FROM "_rumdata" WHERE ${sqlIn("view_id", viewIds)} AND type = 'view' ORDER BY ${store.state.zoConfig.timestamp_column} DESC`,
              start_time: startTime,
              end_time: endTime,
              from: 0,
              size: 50,
            },
          },
          page_type: "logs",
        },
        "RUM",
      );
      return res.data?.hits || [];
    } catch (error) {
      if (!signal?.aborted && !isCancelledRequest(error))
        console.error("Error fetching view events:", error);
      return [];
    }
  };

  /**
   * Fetch action events for the given action ID.
   */
  const fetchActionEvents = async (
    actionId: string[],
    startTime: number,
    endTime: number,
    signal?: AbortSignal,
  ): Promise<any[]> => {
    try {
      const orgId = getOrgId();
      const res = await searchService.search(
        {
          org_identifier: orgId,
          signal,
          query: {
            query: {
              sql: `SELECT * FROM "_rumdata" WHERE action_id IN (${actionId.map((id) => `'${sanitizeTraceId(id)}'`).join(",")}) and type='action' ORDER BY ${store.state.zoConfig.timestamp_column} ASC`,
              start_time: startTime,
              end_time: endTime,
              from: 0,
              size: 250,
            },
          },
          page_type: "logs",
        },
        "RUM",
      );
      return res.data?.hits || [];
    } catch (error) {
      if (!signal?.aborted && !isCancelledRequest(error))
        console.error("Error fetching action events:", error);
      return [];
    }
  };

  /**
   * Fetch all leaf events (resource, error, long_task, action) for the given view IDs.
   */
  const fetchAllViewEvents = async (
    viewIds: string[],
    startTime: number,
    endTime: number,
    signal?: AbortSignal,
  ): Promise<any[]> => {
    try {
      const orgId = getOrgId();
      const res = await searchService.search(
        {
          org_identifier: orgId,
          signal,
          query: {
            query: {
              sql: `SELECT * FROM "_rumdata" WHERE ${sqlIn("view_id", viewIds)} AND (type = 'error' OR type = 'resource' OR type = 'long_task' OR type = 'action') ORDER BY ${store.state.zoConfig.timestamp_column} ASC`,
              start_time: startTime,
              end_time: endTime,
              from: 0,
              size: 250,
            },
          },
          page_type: "logs",
        },
        "RUM",
      );
      return res.data?.hits || [];
    } catch (error) {
      if (!signal?.aborted && !isCancelledRequest(error))
        console.error("Error fetching view events:", error);
      return [];
    }
  };

  const parseActionIds = (actionId: unknown): string[] => {
    if (typeof actionId !== "string" || !actionId) return [];
    try {
      const parsed = JSON.parse(actionId);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  };

  // The RUM Session Replay page only lists sessions whose events carry this flag.
  const hasReplay = (event: any): boolean => event?.session_has_replay === true;

  /** Fetches the browser request and its page view for a trace with a dangling parent, searching only around the window its spans span. */
  const fetchRumEventsForTrace = async (
    traceId: string,
    spans: Record<string, unknown>[],
    signal?: AbortSignal,
  ) => {
    const empty = {
      tracedResources: [] as any[],
      viewEvents: [] as any[],
      actionEvents: [] as any[],
      allViewEvents: [] as any[],
    };

    try {
      if (
        !logStreams.value.includes("_rumdata") ||
        !traceId ||
        featureState(store.state.zoConfig?.features, "rum") === "locked"
      ) {
        return empty;
      }
      if (!hasDanglingParent(spans)) return empty;
      const traceWindow = spanWindowUs(spans);
      if (!traceWindow) return empty;

      const rumStream = await getStream("_rumdata", "logs", true);
      if (signal?.aborted) return empty;
      // Match the trace id under whichever spellings this stream actually carries.
      // Naming a column the stream lacks fails the entire query, so the predicate is
      // built from the schema rather than assuming one namespace. The id is matched
      // in both its padded canonical form and the zero-stripped form SDK 0.4.x
      // stored; non-hex ids fall back to an exact match.
      const sanitized = sanitizeTraceId(traceId);
      const idVariants = traceIdLookupVariants(sanitized);
      const traceIdPredicate = rumFieldEqualsAnySql(
        rumStream?.schema,
        "trace_id",
        idVariants.length ? idVariants : [sanitized],
      );
      if (!traceIdPredicate) return empty;

      const orgId = getOrgId();

      // Query 1: Find the traced resource(s) by trace id (either namespace)
      const tracedRes = await searchService.search(
        {
          org_identifier: orgId,
          signal,
          query: {
            query: {
              sql: `SELECT * FROM "_rumdata" WHERE ${traceIdPredicate} ORDER BY ${store.state.zoConfig.timestamp_column} ASC`,
              start_time: traceWindow.start - BROWSER_REQUEST_LEAD_US,
              end_time: traceWindow.end + BROWSER_REQUEST_LAG_US,
              from: 0,
              size: 10,
            },
          },
          page_type: "logs",
        },
        "RUM",
      );

      const tracedResources: any[] = tracedRes.data?.hits || [];
      if (signal?.aborted || !tracedResources.length) return empty;

      const viewIds = [...new Set(tracedResources.map((r: any) => r.view_id).filter(Boolean))];

      // RUM `date` is milliseconds; without it the trace end is the nearest known instant.
      const dateMs = Number(tracedResources[0]?.date);
      const anchorUs = dateMs > 0 ? dateMs * 1000 : traceWindow.end;
      const viewStart = anchorUs - PAGE_VIEW_WINDOW_US;
      const viewEnd = anchorUs + PAGE_VIEW_WINDOW_US;
      const actionIds = parseActionIds(tracedResources[0]?.action_id);

      const [viewEvents, actionEvents, allViewEvents] = await Promise.all([
        fetchViewEvents(viewIds, viewStart, viewEnd, signal),
        actionIds.length
          ? fetchActionEvents(actionIds, viewStart, viewEnd, signal)
          : Promise.resolve([]),
        fetchAllViewEvents(viewIds, viewStart, viewEnd, signal),
      ]);

      return { tracedResources, viewEvents, actionEvents, allViewEvents };
    } catch (error) {
      if (!signal?.aborted && !isCancelledRequest(error))
        console.error("Error fetching RUM events for trace:", error);
      return empty;
    }
  };

  const tsCol = () => store.state.zoConfig.timestamp_column;

  const resolveParentSpanId = (event: any, actionEvents: any[] = []): string => {
    // Build a lookup of action IDs that were actually fetched and have a span in the tree.
    const fetchedActionIds = new Set(actionEvents.map((a: any) => String(a.action_id)));

    let actionIds: string[] = [];
    try {
      const parsed = JSON.parse(event.action_id || "[]");
      actionIds = Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      // Not a JSON array — treat as a plain string ID.
      if (event.action_id) actionIds = [String(event.action_id)];
    }

    // Use the first action ID that has a real fetched span.
    // If none match, fall through to view_id — a ghost action reference
    // would leave the span orphaned at the root level.
    for (const id of actionIds) {
      if (fetchedActionIds.has(id)) return `rum_action_${id}`;
    }

    if (event.view_id) return `rum_view_${event.view_id}`;
    return "";
  };

  const createLeafSpan = (event: any, parentSpanId: string) => {
    const eventDate = event.date || 0;
    const duration =
      event.resource_duration / 1000000 || event[`${event.type}_duration`] / 1000000 || 0;
    const isTraced = hasRumField(event, "trace_id");

    let operationName: string = t("rum.unknownRumEvent");
    if (event.type === "resource") {
      operationName = `${event.resource_method || "GET"} ${event.resource_url || t("rum.unknownUrl")}`;
    } else if (event.type === "error") {
      operationName = t("common.errorPrefix", {
        message: event.error_message || event.error_type || t("rum.unknownErrorTitle"),
      });
    } else if (event.type === "long_task") {
      operationName = t("rum.longTaskOperation", {
        duration: event.long_task_duration / 1000 || duration,
      });
    }

    return {
      [tsCol()]: eventDate,
      start_time: eventDate * 1_000_000,
      end_time: (eventDate + duration) * 1_000_000,
      duration: duration * 1000,
      span_id: isTraced
        ? String(rumField(event, "span_id"))
        : `rum_${event.type}_${event[`${event.type}_id`] || event.date}`,
      reference_parent_span_id: parentSpanId,
      trace_id:
        normalizeTraceId(rumField(event, "trace_id")) || rumField(event, "trace_id") || undefined,
      operation_name: operationName,
      service_name: event.service || "Frontend",
      span_status:
        event.type === "error" || (event.type === "resource" && event.resource_status_code >= 400)
          ? "ERROR"
          : "OK",
      // What the span details' Error tab reads: a request's HTTP status, an error's type and message.
      ...(event.type === "resource"
        ? { http_response_status_code: event.resource_status_code }
        : {}),
      ...(event.type === "error"
        ? { error_type: event.error_type, status_message: event.error_message }
        : {}),
      span_kind: event.type === "resource" ? SPAN_KIND_CLIENT : SPAN_KIND_UNSPECIFIED,
      rum_event_type: event.type,
      rum_session_id: event.session_id,
      rum_session_has_replay: hasReplay(event),
      _is_trace_bridge: isTraced,
    };
  };

  const makeCollapsedSpan = (
    label: string,
    events: any[],
    viewId: string,
    sessionId: string,
    traceId: string,
    overrides: Record<string, any> = {},
  ) => {
    const dates = events.map((e: any) => e.date || 0).filter((d: number) => d > 0);
    return {
      [tsCol()]: dates.length ? Math.min(...dates) : 0,
      start_time: (dates.length ? Math.min(...dates) : 0) * 1_000_000,
      end_time: (dates.length ? Math.max(...dates) : 0) * 1_000_000,
      duration: 0,
      span_id: `rum_collapsed_${label}_${viewId || "unknown"}`,
      reference_parent_span_id: viewId ? `rum_view_${viewId}` : "",
      trace_id: traceId || undefined,
      operation_name: label,
      service_name: "Frontend",
      span_status: "OK",
      span_kind: SPAN_KIND_UNSPECIFIED,
      rum_event_type: `collapsed_${label}`,
      _is_collapsed_group: true,
      ...overrides,
    };
  };

  const buildViewSpans = (viewEvents: any[], traceId: string): any[] => {
    // A view's documents share its start `date`, so only the version says which is final.
    return collapseViewDocuments(viewEvents).map((view: any) => {
      const viewDuration = view.view_time_spent || view.view_loading_time;
      return {
        [tsCol()]: view.date,
        start_time: (view.date || 0) * 1_000_000,
        end_time: ((view.date || 0) + viewDuration / 1000000) * 1_000_000,
        duration: viewDuration / 1000,
        span_id: `rum_view_${view.view_id}`,
        reference_parent_span_id: "",
        trace_id: traceId || undefined,
        operation_name: t("rum.viewOperation", {
          page: view.view_url || view.view_name || t("rum.unknownPage"),
        }),
        service_name: view.service || "Frontend",
        span_status: "OK",
        span_kind: SPAN_KIND_UNSPECIFIED,
        rum_event_type: "view",
        rum_session_id: view.session_id,
        rum_session_has_replay: hasReplay(view),
      };
    });
  };

  const buildActionSpans = (
    actionEvents: any[],
    firstTracedResource: any,
    traceId: string,
    tracedTimestamp: number,
  ): any[] => {
    const spans: any[] = [];
    const tracedActionIds: string[] = (() => {
      try {
        return JSON.parse(firstTracedResource?.action_id || "[]");
      } catch {
        return [];
      }
    })();

    const actionsToShow: any[] = [];
    const actionsToCollapse: any[] = [];

    for (const action of actionEvents) {
      const distance = Math.abs((action.date || 0) - tracedTimestamp);
      const isParentAction = tracedActionIds.includes(String(action.action_id));
      if (distance <= ACTION_PROXIMITY_MS || isParentAction) {
        actionsToShow.push(action);
      } else {
        actionsToCollapse.push(action);
      }
    }

    for (const action of actionsToShow) {
      spans.push({
        [tsCol()]: action.date,
        start_time: (action.date || 0) * 1_000_000,
        end_time: ((action.date || 0) + (action.action_loading_time / 1000000 || 0)) * 1_000_000,
        duration: action.action_loading_time / 1000,
        span_id: `rum_action_${action.action_id}`,
        reference_parent_span_id: action.view_id ? `rum_view_${action.view_id}` : "",
        trace_id: traceId || undefined,
        operation_name: t("rum.actionOperation", {
          type: action.action_type || t("rum.unknown"),
          target: action.action_target_name || t("rum.unknown"),
        }),
        service_name: action.service || "Frontend",
        span_status: "OK",
        span_kind: SPAN_KIND_UNSPECIFIED,
        rum_event_type: "action",
        rum_session_id: action.session_id,
        rum_session_has_replay: hasReplay(action),
      });
    }

    if (actionsToCollapse.length > 0) {
      spans.push(
        makeCollapsedSpan(
          t("rum.collapsedOtherActions", { count: actionsToCollapse.length }),
          actionsToCollapse,
          firstTracedResource?.view_id,
          firstTracedResource?.session_id,
          traceId,
          {
            rum_event_type: "collapsed_actions",
            rum_session_id: firstTracedResource?.session_id,
            rum_session_has_replay: hasReplay(firstTracedResource),
          },
        ),
      );
    }

    return spans;
  };

  const classifyLeafEvents = (allViewEvents: any[]) => {
    const staticAssets: any[] = [];
    const apiCalls: any[] = [];
    const errors: any[] = [];
    const longTasks: any[] = [];

    for (const event of allViewEvents) {
      if (event.type === "view" || event.type === "action") continue;
      if (event.type === "error") {
        errors.push(event);
      } else if (event.type === "long_task") {
        longTasks.push(event);
      } else if (
        event.type === "resource" &&
        event.resource_type &&
        ["js", "css", "image", "font", "media"].includes(event.resource_type)
      ) {
        staticAssets.push(event);
      } else {
        apiCalls.push(event);
      }
    }

    return { staticAssets, apiCalls, errors, longTasks };
  };

  const traceIdOf = (event: any): string => {
    const raw = rumField<string>(event, "trace_id") || "";
    return normalizeTraceId(raw) || raw;
  };

  // The view's other requests belong to other traces; listing each buries the one opened here.
  const splitRequestsByTrace = (apiCalls: any[], tracedResources: any[], traceId: string) => {
    if (!traceId) return { ownRequests: apiCalls, otherRequests: [] as any[] };
    const ownRequests = apiCalls.filter((event) => traceIdOf(event) === traceId);
    const otherRequests = apiCalls.filter((event) => traceIdOf(event) !== traceId);
    // A busy view can fill the leaf page before the traced request is reached.
    if (!ownRequests.length) {
      ownRequests.push(...tracedResources.filter((event) => event?.type === "resource"));
    }
    return { ownRequests, otherRequests };
  };

  const buildResourceSpans = (apiCalls: any[], actionEvents: any[]): any[] =>
    apiCalls.map((event) => createLeafSpan(event, resolveParentSpanId(event, actionEvents)));

  const buildOtherRequestSpans = (
    otherRequests: any[],
    firstTracedResource: any,
    traceId: string,
  ): any[] => {
    if (!otherRequests.length) return [];
    return [
      makeCollapsedSpan(
        t("rum.collapsedOtherRequests", { count: otherRequests.length }),
        otherRequests,
        firstTracedResource?.view_id,
        firstTracedResource?.session_id,
        traceId,
        {
          rum_event_type: "collapsed_requests",
          rum_session_id: firstTracedResource?.session_id,
          rum_session_has_replay: hasReplay(firstTracedResource),
        },
      ),
    ];
  };

  const buildErrorSpans = (
    errors: any[],
    firstTracedResource: any,
    traceId: string,
    actionEvents: any[] = [],
  ): any[] => {
    if (!errors.length) return [];
    const spans: any[] = [];

    for (const event of errors.slice(0, 3)) {
      spans.push(createLeafSpan(event, resolveParentSpanId(event, actionEvents)));
    }

    if (errors.length > 3) {
      spans.push(
        makeCollapsedSpan(
          t("rum.collapsedMoreErrors", { count: errors.length - 3 }),
          errors.slice(3),
          firstTracedResource?.view_id,
          firstTracedResource?.session_id,
          traceId,
          { span_status: "ERROR" },
        ),
      );
    }

    return spans;
  };

  const buildStaticAssetSpans = (
    staticAssets: any[],
    firstTracedResource: any,
    traceId: string,
  ): any[] => {
    if (!staticAssets.length) return [];

    if (staticAssets.length <= 5) {
      return staticAssets.map((event) =>
        createLeafSpan(event, event.view_id ? `rum_view_${event.view_id}` : ""),
      );
    }

    const spans: any[] = [];
    for (const event of staticAssets.slice(0, 3)) {
      spans.push(createLeafSpan(event, event.view_id ? `rum_view_${event.view_id}` : ""));
    }

    const remaining = staticAssets.length - 3;
    spans.push(
      makeCollapsedSpan(
        t("rum.collapsedStaticAssets", { count: remaining }),
        staticAssets.slice(3),
        firstTracedResource?.view_id,
        firstTracedResource?.session_id,
        traceId,
      ),
    );

    return spans;
  };

  const buildLongTaskSpans = (
    longTasks: any[],
    firstTracedResource: any,
    traceId: string,
  ): any[] => {
    if (!longTasks.length) return [];

    if (longTasks.length <= 2) {
      return longTasks.map((event) =>
        createLeafSpan(event, event.view_id ? `rum_view_${event.view_id}` : ""),
      );
    }

    return [
      makeCollapsedSpan(
        t("rum.collapsedLongTasks", { count: longTasks.length }),
        longTasks,
        firstTracedResource?.view_id,
        firstTracedResource?.session_id,
        traceId,
      ),
    ];
  };

  const registerServiceColors = (spans: any[]) => {
    const traceObj = searchObj.data.traceDetails.selectedTrace as any;
    if (!traceObj?.service_name) return;

    const uniqueServices = new Set(spans.map((s: any) => s.service_name).filter(Boolean));
    for (const svc of uniqueServices) {
      if (!traceObj.service_name.find((s: any) => s.service_name === svc)) {
        traceObj.service_name.push({ service_name: svc, count: 1 });
      }
    }
  };

  /**
   * Format RUM events as trace spans with full parent-child hierarchy.
   * Builds Session → View → Action → Resource/Error/LongTask → Backend spans.
   * Only the traced request is shown; the view's other requests collapse into one row.
   */
  const formatRumEventsAsSpans = (
    tracedResources: any[],
    viewEvents: any[],
    actionEvents: any[],
    allViewEvents: any[],
  ) => {
    // An empty view page still shows the traced request, via the fallback in splitRequestsByTrace.
    if (!allViewEvents.length && !tracedResources.length) return [];

    const firstTracedResource = tracedResources[0];
    const rawTraceId = rumField<string>(firstTracedResource, "trace_id") || "";
    const traceId = normalizeTraceId(rawTraceId) || rawTraceId;
    const tracedTimestamp = firstTracedResource?.date || 0;

    const { staticAssets, apiCalls, errors, longTasks } = classifyLeafEvents(allViewEvents);
    const { ownRequests, otherRequests } = splitRequestsByTrace(apiCalls, tracedResources, traceId);

    const spans: any[] = [
      ...buildViewSpans(viewEvents, traceId),
      ...buildActionSpans(actionEvents, firstTracedResource, traceId, tracedTimestamp),
      ...buildResourceSpans(ownRequests, actionEvents),
      ...buildOtherRequestSpans(otherRequests, firstTracedResource, traceId),
      ...buildErrorSpans(errors, firstTracedResource, traceId, actionEvents),
      ...buildStaticAssetSpans(staticAssets, firstTracedResource, traceId),
      ...buildLongTaskSpans(longTasks, firstTracedResource, traceId),
    ];

    spans.sort((a: any, b: any) => (a[tsCol()] || 0) - (b[tsCol()] || 0));

    registerServiceColors(spans);

    return spans;
  };

  return {
    fetchRumEventsForTrace,
    formatRumEventsAsSpans,
  };
}
