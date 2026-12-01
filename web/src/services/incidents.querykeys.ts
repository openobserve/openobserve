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

import { orgKey } from "@/composables/query/keys";
import type { IncidentListParams } from "./incidents";
import type { ActionItemListParams, ReviewListParams } from "@/ts/interfaces/incidentReview";
import type { WorkflowInput } from "@/ts/interfaces/incidentWorkflows";

/**
 * Keys only, dependency-free apart from `orgKey`, so a write in another domain
 * can drop this scope without importing this domain's transport — and so two
 * domains invalidating each other cannot form an import cycle.
 *
 * `all` is the invalidation scope; the rest are entries beneath it.
 */
export const incidentKeys = {
  all: (org: string) => orgKey(org, "incidents"),
  settings: (org: string) => orgKey(org, "incidents", "settings"),
  fields: (org: string) => orgKey(org, "incidents", "fields"),
  types: (org: string) => orgKey(org, "incidents", "types"),
  workflows: (org: string) => orgKey(org, "incidents", "workflows"),
  workflowPreview: (org: string, workflow: WorkflowInput | null) =>
    orgKey(org, "incidents", "workflow-preview", workflow),
  workflowRuns: (org: string, id: string) => orgKey(org, "incidents", "workflow-runs", id),
  list: (org: string, status: string, limit: number, offset: number) =>
    orgKey(org, "incidents", "list", { status, limit, offset }),
  page: (org: string, params: IncidentListParams) => orgKey(org, "incidents", "page", params),
  review: (org: string, id: string) => orgKey(org, "incidents", "review", id),
  reviewLists: (org: string) => orgKey(org, "incidents", "reviews"),
  reviewList: (org: string, params: ReviewListParams) =>
    orgKey(org, "incidents", "reviews", params),
  actionItemLists: (org: string) => orgKey(org, "incidents", "action-item-pages"),
  actionItemList: (org: string, params: ActionItemListParams) =>
    orgKey(org, "incidents", "action-item-pages", params),
  actionItems: (org: string, id: string) => orgKey(org, "incidents", "action-items", id),
  detail: (org: string, id: string) => orgKey(org, "incidents", "detail", id),
  events: (org: string, id: string, incremental = false) =>
    incremental
      ? orgKey(org, "incidents", "events", id, "incremental")
      : orgKey(org, "incidents", "events", id),
  brief: (org: string, id: string) => orgKey(org, "incidents", "brief", id),
  links: (org: string, id: string) => orgKey(org, "incidents", "links", id),
  contexts: (org: string, id: string) => orgKey(org, "incidents", "contexts", id),
  resolveDraft: (org: string, id: string) =>
    [...incidentKeys.detail(org, id), "resolve-draft"] as const,
  recoveryChecks: (org: string, id: string) => orgKey(org, "incidents", "recovery-checks", id),
  fields: (org: string) => orgKey(org, "incidents", "fields"),
  types: (org: string) => orgKey(org, "incidents", "types"),
  rcaRun: (org: string, id: string, run: string) =>
    orgKey(org, "incidents", "detail", id, "rca-run", run),
  statusPage: (org: string, id: string) => orgKey(org, "incidents", "status-page", id),
  statusPagePreview: (org: string, id: string) =>
    orgKey(org, "incidents", "status-page", id, "preview"),
  statusPageDetails: (org: string, pageId: string) =>
    orgKey(org, "incidents", "status-page-details", pageId),
  stakeholderDraft: (org: string, id: string, audience: string) =>
    orgKey(org, "incidents", "stakeholder-draft", id, audience),
};
