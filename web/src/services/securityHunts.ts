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

import http from "./http";
import type { Incident } from "./incidents";
import type { CasePriority } from "./securityCases";
import type { HuntQuery } from "@/utils/security/huntLink";
import type { StreamPlan } from "@/utils/security/streamPlan";

export type HuntStatus = "active" | "paused" | "closed";
export type HuntOutcome = "confirmed" | "no_findings" | "inconclusive";
export type HuntOnNew = "notify" | "case";

/** A hunt's window: relative to each run, or a fixed span in microseconds. */
export type HuntTimeRange = { relativeMinutes: number } | { start: number; end: number };

/** A plan as stored with a hunt: the server keeps what the hunt SQL reads, without stats. */
export type StoredPlan = Pick<StreamPlan, "stream" | "columns" | "failure"> & {
  actionColumn: string | null;
  messageColumn: string | null;
  dstIpColumns: string[];
  urlColumns: string[];
};

export type HuntQuerySpec =
  | { kind: "cross"; label?: string; query: HuntQuery; plans: StoredPlan[] }
  | { kind: "sql"; label?: string; sql: string; stream?: string };

export interface HuntSchedule {
  /** 60 to 10,080. */
  intervalMinutes: number;
  onNew: HuntOnNew;
}

export interface HuntLastRun {
  /** Microseconds. */
  at: number;
  status: "succeeded" | "skipped" | "error";
  results: number;
  new: number;
  error: string | null;
  caseId: string | null;
}

export interface HuntDraft {
  name: string;
  hypothesis: string;
  techniques: string[];
  status: HuntStatus;
  outcome: HuntOutcome | null;
  timeRange: HuntTimeRange;
  queries: HuntQuerySpec[];
  schedule: HuntSchedule | null;
  templateId: string | null;
}

export interface Hunt extends HuntDraft {
  id: string;
  owner: string;
  lastRun: HuntLastRun | null;
  bookmarkCount: number;
  createdAt: number;
  updatedAt: number;
  /** The owner or a Security admin. */
  canEdit: boolean;
}

export interface HuntTemplate {
  id: string;
  name: string;
  hypothesis: string;
  techniques: string[];
  timeRange: HuntTimeRange;
  queries: HuntQuerySpec[];
}

export interface BookmarkDraft {
  stream: string;
  /** The event's `_timestamp`, µs. */
  eventTs: number;
  eventId?: string | null;
  fields: Record<string, unknown>;
  note?: string;
}

export interface Bookmark {
  id: string;
  huntId: string;
  stream: string;
  eventTs: number;
  eventId: string | null;
  fields: Record<string, unknown>;
  note: string;
  createdBy: string;
  createdAt: number;
  /** Its author, the hunt owner or a Security admin. */
  canDelete: boolean;
}

export interface HuntCaseRequest {
  huntId: string;
  /** Absent sends every bookmark. */
  bookmarkIds?: string[];
  caseId?: string;
  title?: string;
  priority?: CasePriority;
  note?: string;
}

/** Most queries one hunt holds; the server refuses more. */
export const MAX_HUNT_QUERIES = 10;
/** Most snapshot fields one bookmark keeps. */
export const MAX_BOOKMARK_FIELDS = 50;
export const MAX_BOOKMARK_NOTE_CHARS = 2000;
/** Bounds of a schedule's interval, in minutes. */
export const MIN_SCHEDULE_MINUTES = 60;
export const MAX_SCHEDULE_MINUTES = 10080;

const base = (org: string) => `/api/${org}/security/hunts`;

const securityHunts = {
  list: (org: string) => http().get<{ hunts: Hunt[] }>(base(org)),
  templates: (org: string) => http().get<{ templates: HuntTemplate[] }>(`${base(org)}/templates`),
  get: (org: string, id: string) => http().get<Hunt>(`${base(org)}/${encodeURIComponent(id)}`),
  create: (org: string, draft: HuntDraft) => http().post<Hunt>(base(org), draft),
  update: (org: string, id: string, draft: HuntDraft) =>
    http().put<Hunt>(`${base(org)}/${encodeURIComponent(id)}`, draft),
  remove: (org: string, id: string) => http().delete(`${base(org)}/${encodeURIComponent(id)}`),
  bookmarks: (org: string, id: string) =>
    http().get<{ bookmarks: Bookmark[] }>(`${base(org)}/${encodeURIComponent(id)}/bookmarks`),
  addBookmark: (org: string, id: string, draft: BookmarkDraft) =>
    http().post<Bookmark>(`${base(org)}/${encodeURIComponent(id)}/bookmarks`, {
      stream: draft.stream,
      eventTs: draft.eventTs,
      eventId: draft.eventId ?? null,
      fields: draft.fields,
      ...(draft.note?.trim() ? { note: draft.note.trim() } : {}),
    }),
  removeBookmark: (org: string, id: string, bookmarkId: string) =>
    http().delete(
      `${base(org)}/${encodeURIComponent(id)}/bookmarks/${encodeURIComponent(bookmarkId)}`,
    ),
  /** The case promote route, snake_case like its other bodies. */
  promoteToCase: (org: string, req: HuntCaseRequest) =>
    http().post<Incident>(`/api/${org}/security/cases`, {
      hunt_id: req.huntId,
      ...(req.bookmarkIds?.length ? { bookmark_ids: req.bookmarkIds } : {}),
      ...(req.caseId ? { case_id: req.caseId } : {}),
      ...(req.title?.trim() ? { title: req.title.trim() } : {}),
      ...(req.priority ? { priority: req.priority } : {}),
      ...(req.note?.trim() ? { note: req.note.trim() } : {}),
    }),
};

export default securityHunts;
