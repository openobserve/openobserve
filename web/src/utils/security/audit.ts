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

import type { SecurityAuditEvent } from "@/services/security";

export type AuditAction =
  "created" | "changed" | "deleted" | "enabled" | "disabled" | "refused" | "unchanged";

const ACTIONS: readonly AuditAction[] = [
  "created",
  "changed",
  "deleted",
  "enabled",
  "disabled",
  "refused",
  "unchanged",
];

type AuditRow = Pick<SecurityAuditEvent, "method" | "path" | "query" | "status_code" | "verb">;

/** What a recorded write did: the server's verb, else read from its status, method and route. */
export function auditAction(event: AuditRow): AuditAction {
  if (isAuditAction(event.verb)) return event.verb;
  if (event.status_code < 200 || event.status_code >= 300) return "refused";
  return methodAction(event.method, event.path, event.query);
}

function isAuditAction(verb: string | undefined): verb is AuditAction {
  return !!verb && (ACTIONS as readonly string[]).includes(verb);
}

function methodAction(method: string, path: string, query: string): AuditAction {
  if (method === "DELETE") return "deleted";
  if (/\/enable$/.test(path)) return /(^|&)value=false(&|$)/.test(query) ? "disabled" : "enabled";
  if (method === "POST") return "created";
  return "changed";
}
