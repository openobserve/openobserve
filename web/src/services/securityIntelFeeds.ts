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

export const FEED_KINDS = [
  "taxii21",
  "misp",
  "otx",
  "threatfox",
  "urlhaus",
  "feodo",
  "cisa_kev",
] as const;
export type FeedKind = (typeof FEED_KINDS)[number];

export const FEED_SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type FeedSeverity = (typeof FEED_SEVERITIES)[number];

export const FEED_TLPS = ["clear", "green", "amber", "amber+strict", "red"] as const;
export type FeedTlp = (typeof FEED_TLPS)[number];

export type FeedHealthStatus = "never" | "ok" | "warning" | "error";

/** The header a feed sends; `value` is a reference such as `{{secrets.OTX_KEY}}`, never the key itself. */
export interface FeedCredential {
  header: string;
  value: string;
}

export interface FeedInput {
  name: string;
  kind: FeedKind;
  url: string;
  collection?: string | null;
  credential?: FeedCredential | null;
  cadence_minutes?: number;
  jitter_minutes?: number;
  enabled?: boolean;
  confidence?: number;
  severity?: FeedSeverity;
  tlp?: FeedTlp;
}

export interface FeedSkipped {
  invalid: number;
  /** STIX indicators not valid yet; health written before this reason existed lacks it. */
  pending?: number;
  unsupported_type: number;
  complex_pattern: number;
  duplicate: number;
  over_cap: number;
}

/** The last sync's outcome; timestamps are microseconds. */
export interface FeedHealth {
  status: FeedHealthStatus;
  last_sync_at: number | null;
  last_success_at: number | null;
  mode: "full" | "incremental" | null;
  duration_ms: number;
  added: number;
  updated: number;
  unchanged: number;
  expired: number;
  withdrawn: number;
  revoked: number;
  active: number;
  skipped: FeedSkipped;
  warnings: string[];
  error: string | null;
}

export interface Feed extends Required<Omit<FeedInput, "collection" | "credential">> {
  id: string;
  collection: string | null;
  credential: FeedCredential | null;
  list_kind: "ioc" | "cve";
  next_run_at: number | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  health: FeedHealth;
}

const feedsPath = (org: string) => `/api/${org}/security/intel/feeds`;
const feedPath = (org: string, id: string) => `${feedsPath(org)}/${encodeURIComponent(id)}`;

const securityIntelFeeds = {
  list: (org: string, signal?: AbortSignal) =>
    http().get<{ feeds: Feed[] }>(feedsPath(org), { signal }),
  get: (org: string, id: string) => http().get<Feed>(feedPath(org, id)),
  create: (org: string, body: FeedInput) => http().post<Feed>(feedsPath(org), body),
  update: (org: string, id: string, body: FeedInput) => http().put<Feed>(feedPath(org, id), body),
  remove: (org: string, id: string) => http().delete(feedPath(org, id)),
  /** Answers 202 with the job set due now, or 409 while a sync of the feed runs. */
  sync: (org: string, id: string) =>
    http().post<{ next_run_at: number }>(`${feedPath(org, id)}/sync`),
};

export default securityIntelFeeds;
