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

export interface NamedMethod {
  id: string;
  name: string;
}

export type MethodState = "active" | "retired";

export interface PersonMethod extends NamedMethod {
  state: MethodState;
  /** Microseconds. */
  since: number;
}

export interface SignInPerson {
  email: string;
  name: string | null;
  member: boolean;
  /** Every method was retired by an admin; only an admin lets them in again. */
  locked: boolean;
  methods: PersonMethod[];
  /** A Native user: their password keeps working beside these methods. */
  password: boolean;
  /** Other orgs the user belongs to, which a revoke also ends; never named. */
  other_orgs: number;
}

export interface MethodCount extends NamedMethod {
  people: number;
  /** People for whom it is the only active method. */
  only: number;
}

export interface SignInDomain {
  domain: string;
  state: "verified" | "failed" | "pending";
  /** Null where the caller speaks for every domain. */
  verified_via: "dns" | "openobserve" | null;
  domain_method: NamedMethod | null;
  counts: { people: number; by_method: MethodCount[]; no_method: number; refused: number };
}

export interface SignInListing {
  domains: SignInDomain[];
  people: SignInPerson[];
  total: number;
  next_cursor: number | null;
  methods: NamedMethod[];
  email_link: boolean;
  /** Why the server cannot email links; null when it can. */
  email_link_issue: EmailLinkIssue | null;
  /** Microseconds; when a link email last failed. */
  email_link_failed_at: number | null;
}

export type EmailLinkIssue = "off" | "not_loaded" | "failing";

export type RefusedReason =
  "other_method" | "domain_method" | "retired_method" | "all_retired" | "native_user" | "root_user";
export type RefusedFix =
  "use_domain_method" | "email_link" | "restore" | "allow" | "allow_again" | "not_allowed";

export interface RefusedSignIn {
  key: string;
  email: string;
  name: string | null;
  member: boolean;
  tried: NamedMethod;
  usual: PersonMethod[];
  reason: RefusedReason;
  fix: RefusedFix;
  first_at: number;
  last_at: number;
  attempts: number;
  /** Microseconds; when this sign-in's emailed link went out, null when none was sent. */
  link_sent_at: number | null;
  /** A Native user, whose password keeps working once SSO is allowed. */
  password: boolean;
}

export interface RefusedSignIns {
  rows: RefusedSignIn[];
  /** Attempts the per-domain cap pushed out in the last 30 days. */
  dropped_attempts: number;
}

export interface SignInListParams {
  domain?: string;
  method?: string;
  /** active, retired, none (no active method) or only (with `method`: their only active one). */
  state?: string;
  q?: string;
  cursor?: number;
  limit?: number;
}

export interface RetireBody {
  domain: string;
  method?: string;
  emails?: string[];
  all?: boolean;
}

export interface RetireOutcome {
  retired: number;
  people: number;
  left_without_method: number;
  out_of_scope: number;
  no_account: number;
  account_changed: number;
}

const base = (org: string) => `/api/${org}/settings/sign_in_methods`;

const signInMethods = {
  list: (org: string, params: SignInListParams) => http().get<SignInListing>(base(org), { params }),
  refused: (org: string, domain?: string) =>
    http().get<RefusedSignIns>(`${base(org)}/refused`, { params: { domain } }),
  retire: (org: string, body: RetireBody) =>
    http().post<RetireOutcome>(`${base(org)}/retire`, body),
  restore: (org: string, email: string, method: string) =>
    http().post(`${base(org)}/restore`, { email, method }),
  allowAgain: (org: string, email: string) => http().post(`${base(org)}/allow_again`, { email }),
  allow: (org: string, key: string) =>
    http().post(`${base(org)}/refused/${encodeURIComponent(key)}/allow`, {}),
};

export default signInMethods;
