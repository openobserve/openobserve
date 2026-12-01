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

import type { Incident } from "@/services/incidents";

export type ReviewState = "draft" | "in_review" | "published" | "skipped";

export interface ReviewSections {
  impact: string;
  trigger: string;
  contributing: string[];
  ruled_out: string[];
  went_well: string;
  hard: string;
  open_questions: string;
  addendum?: string;
}

export interface ReviewTimelineEntry {
  at: number;
  kind: string;
  text: string;
  evidence_ref?: string;
  source_event?: number;
}

export interface ReviewEvidence {
  id: string;
  query: string | null;
  streams: string[];
  start_us: number;
  end_us: number;
  result_summary: unknown;
  duration_ms: number | null;
  stream_type?: string;
  query_language?: "sql" | "promql" | "filter";
  redacted?: { by: string; reason: string; at: number };
}

export interface ReviewDelivery {
  key: string;
  approved_version: number;
  channel: string;
  destination_id: string;
  state: "pending" | "sending" | "sent" | "failed" | "possible_duplicate" | "superseded";
  attempts: number;
  last_error: string | null;
  claimed_at: number | null;
  sent_at: number | null;
}

export interface PublishedReview {
  version: number;
  title: string;
  body: string;
  leadership_summary: string;
  customer_statement: string | null;
  sections: ReviewSections;
  timeline: ReviewTimelineEntry[];
  cause: { sentence: string; trust: "reviewed" | "unconfirmed" };
  action_items: { title: string; owner: string | null; due_at: number | null; state: string }[];
  action_items_omitted: number;
  evidence_snapshot: ReviewEvidence[];
}

export interface Review {
  id: string;
  org_id: string;
  incident_id: string;
  state: ReviewState;
  required: boolean;
  due_at: number | null;
  overdue: boolean;
  title: string;
  leadership_summary: string;
  body: string;
  sections: ReviewSections;
  timeline: ReviewTimelineEntry[];
  evidence_snapshot: ReviewEvidence[] | null;
  customer_statement: string | null;
  ai_sections: string[];
  source_run_id: string | null;
  author_email: string;
  approvers: string[];
  recipients: string[];
  approved_by: string | null;
  approved_version: number | null;
  approved_at: number | null;
  published_at: number | null;
  published_body: PublishedReview | null;
  deliveries: ReviewDelivery[];
  skip_reason: string | null;
  version: number;
  created_at: number;
  updated_at: number;
  draft: {
    state: "requested" | "drafting" | "ready" | "failed" | null;
    sections: string[] | null;
    requested_at: number | null;
    attempts: number;
    error: string | null;
  };
  warnings: string[];
}

export type PutReview = Pick<Review, "version"> &
  Partial<
    Pick<
      Review,
      "title" | "leadership_summary" | "body" | "sections" | "timeline" | "customer_statement"
    >
  >;

export interface ApproveReview {
  version: number;
  ack_unreviewed?: string[];
}

export interface ReviewListParams {
  state?: ReviewState;
  due_before?: number;
  team?: string;
  cursor?: string;
  limit?: number;
}

export interface ReviewPage {
  reviews: Review[];
  next_cursor: string | null;
}

export type ReviewFormat = "md" | "html" | "pdf";
export type ReviewVariant = "leadership" | "engineering";

export type ActionItemKind = "investigate" | "mitigate" | "repair" | "detect" | "prevent";
export type ActionItemState = "proposed" | "open" | "in_progress" | "done" | "wont_do";

export interface ActionItem {
  id: string;
  org_id: string;
  incident_id: string;
  title: string;
  detail: string | null;
  kind: ActionItemKind;
  priority: Incident["severity"];
  state: ActionItemState;
  owner_email: string | null;
  owner_team_id: string | null;
  due_at: number | null;
  done_at: number | null;
  done_by: string | null;
  done_proof: string | null;
  tracker_kind: string | null;
  tracker_key: string | null;
  tracker_url: string | null;
  tracker_state: "pending" | "creating" | "linked" | "failed" | null;
  origin: "ai" | "human" | "system";
  origin_ref: string | null;
  cause_class: string | null;
  service_name: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  suggested_owner_email: string | null;
  suggested_due_at: number | null;
  overdue: boolean;
  recurrence_count?: number | null;
  recurrences_since_done?: number | null;
}

export type CreateActionItem = Pick<ActionItem, "title" | "kind" | "priority"> &
  Partial<Pick<ActionItem, "detail" | "owner_email" | "owner_team_id" | "due_at" | "service_name">>;

export interface AcceptActionItem {
  owner_email?: string | null;
  owner_team_id?: string | null;
  due_at: number;
}

export type PatchActionItem = Partial<
  CreateActionItem & Pick<ActionItem, "state" | "done_proof">
> & {
  expected_updated_at: number;
};

export type LinkTracker = { destination: string } | { url: string; key: string; kind: string };

export interface ActionItemListParams {
  state?: ActionItemState | `${ActionItemState},${string}`;
  owner_team?: string;
  owner?: string;
  kind?: ActionItemKind;
  overdue?: boolean;
  q?: string;
  incident_from?: number;
  incident_to?: number;
  cursor?: string;
  limit: number;
}

export interface ActionItemPage {
  items: ActionItem[];
  next_cursor: string | null;
}
