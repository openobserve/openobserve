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

import { computed, type ComputedRef } from "vue";
import type { RouteLocationRaw, Router } from "vue-router";

import {
  approvalEntity,
  approvalFolderId,
  approvalName,
  approvalObjectId,
  approvalOutcomeOf,
  approvalStream,
  approvalTargetRoute,
  approvalToolEntity,
  approvalTotal,
  navigationObjectKey,
  type ApprovalBlockData,
  type ApprovalResultItem,
  type AssistantSession,
  type ResolvedBlockData,
} from "@/composables/assistant/pure";

import { isBareId, panelDashboardId, panelTabId, readableCard } from "./approvalText";
import type { ApprovalResultState } from "./approvals.types";

// The detail routes an Open lands on, and the type and target key each id is read back as.
const OPENED_OBJECT: Readonly<Record<string, { type: string; param: string; key: string }>> = {
  viewDashboard: { type: "dashboard", param: "dashboard", key: "dashboard_id" },
  alertDetail: { type: "alert", param: "alert_id", key: "alert_id" },
  incidentDetail: { type: "incident", param: "id", key: "incident_id" },
  pipelineEditor: { type: "pipeline", param: "id", key: "pipeline_id" },
};

const keysOfSession = new WeakMap<object, ComputedRef<string>>();

/** The result states whose card offers an Open or Check list. */
export const OPEN_STATES: ReadonlySet<ApprovalResultState> = new Set([
  "approved",
  "done",
  "editing",
  "standing",
]);

/** Where an approved write's result leads: its object, or the list a create with no id is found in. */
export interface ApprovalOpen {
  open: RouteLocationRaw | null;
  checkList: RouteLocationRaw | null;
}

/** The approval result's Open and Check list targets; the card and the link dedupe both read this. */
export function approvalOpenOf(
  card: ApprovalBlockData,
  items: ApprovalResultItem[],
  org: string,
): ApprovalOpen {
  const facts = readableCard({ ...card, targets: card.targets ?? [] });
  const made = items.length === 1 && items[0].status === "done" ? items[0] : null;
  return {
    open: targetOf(facts, made, org),
    checkList: made && !made.id && !made.link ? approvalListTo(card, org) : null,
  };
}

/** The list a batch, or a create with no id, opens; only alerts and dashboards have one. */
export function approvalListTo(
  card: Pick<ApprovalBlockData, "targets">,
  org: string,
): RouteLocationRaw | null {
  const type = approvalEntity(card);
  return type === "alert" || type === "dashboard" ? approvalTargetRoute(org, { type }) : null;
}

/** The name the card's Open is labelled with; a generated id never reads as one. */
export function approvalOpenName(card: ApprovalBlockData): string {
  const facts = readableCard({ ...card, targets: card.targets ?? [] });
  const name = approvalName(facts) ?? "";
  return isBareId(name) ? "" : name;
}

/** `type:id` of each object an approved single write in the chat opens, and `list:<route>` of each Check list, joined by newlines. */
export function approvalOpenKeys(session: AssistantSession, router: Router): string {
  let keys = keysOfSession.get(session);
  if (!keys) {
    // One scan per chat, shared by its messages; an unchanged string re-renders none of them.
    keys = computed(() => scanOpenKeys(session, router));
    keysOfSession.set(session, keys);
  }
  return keys.value;
}

// An approval the server could not carry out changed nothing, wherever it was given; a reopened chat's decision is its own.
export function resolvedState(
  block: ResolvedBlockData,
): Exclude<ApprovalResultState, "waiting_elsewhere"> {
  if (block.expired) return "expired";
  if (block.withdrawn) return "withdrawn";
  if (block.answer !== undefined) return "answered";
  if (block.approved && (block.outcome === "failed" || block.outcome === "denied")) return "failed";
  if (block.approved && block.outcome === "skipped") return "skipped";
  if (block.approved && block.by === "grant") return "standing";
  if (block.approved && block.outcome === "partial") return "partial";
  const applied =
    block.outcome === "approved" &&
    block.items?.length &&
    block.items.every((item) => item.status === "done");
  if (block.approved && (block.recorded || applied)) return "done";
  if (block.recorded) return "declined";
  return block.approved ? "approved_elsewhere" : "declined_elsewhere";
}

function scanOpenKeys(session: AssistantSession, router: Router): string {
  const blocks = session.messages.flatMap((message) => message.contentBlocks ?? []);
  const answers = new Map<string, ResolvedBlockData>();
  for (const block of blocks) if (block.resolved) answers.set(block.resolved.id, block.resolved);
  const keys = new Set<string>();
  for (const block of blocks) {
    const card = block.approval;
    if (!card || card.kind === "delete") continue;
    const resolved = answers.get(card.id);
    const result = approvalOutcomeOf(session, card.id).result;
    // Only this browser's own whole success shows an Open; another tab's, a partial or a failed one does not.
    const own = result
      ? result.status === "done"
      : !!resolved?.recorded && OPEN_STATES.has(resolvedState(resolved));
    if (!own) continue;
    // An undone create still counts: its object is gone, so no link to it may come back.
    const { open, checkList } = approvalOpenOf(
      card,
      result?.items ?? resolved?.items ?? [],
      session.org,
    );
    const key = (open && objectKeyOf(router, open)) || (checkList && listKeyOf(router, checkList));
    if (key) keys.add(key);
  }
  return [...keys].sort().join("\n");
}

// What the card's Open would push, read back as the object it lands on; an unresolvable one is no Open.
function objectKeyOf(router: Router, to: RouteLocationRaw): string | null {
  const resolved = resolvedOf(router, to);
  const opened = resolved ? OPENED_OBJECT[String(resolved.name)] : undefined;
  if (!resolved || !opened) return null;
  const id = firstOf(resolved.params[opened.param]) ?? firstOf(resolved.query[opened.param]);
  return navigationObjectKey({ resource_type: opened.type, target: { [opened.key]: id } });
}

function listKeyOf(router: Router, to: RouteLocationRaw): string | null {
  const resolved = resolvedOf(router, to);
  return resolved?.name ? `list:${String(resolved.name)}` : null;
}

function resolvedOf(router: Router, to: RouteLocationRaw) {
  try {
    const resolved = router.resolve(to);
    return resolved.href && resolved.matched.length ? resolved : null;
  } catch {
    return null;
  }
}

function firstOf(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

// The write's own answer wins over what the card asked for; a new panel opens its dashboard.
function targetOf(
  facts: ApprovalBlockData,
  made: ApprovalResultItem | null,
  org: string,
): RouteLocationRaw | null {
  if (facts.kind === "delete") return null;
  if (approvalTotal(facts) > 1) return approvalListTo(facts, org);
  const created = made && createdTo(facts, made, org);
  if (created) return created;
  const folder = approvalFolderId(facts) ?? undefined;
  const dashboard = panelDashboardId(facts);
  if (dashboard)
    return approvalTargetRoute(org, {
      type: "dashboard",
      id: dashboard,
      folder,
      tab: panelTabId(facts) ?? undefined,
    });
  const id = approvalObjectId(facts);
  const type = facts.targets?.[0]?.type ?? approvalToolEntity(facts);
  if (type === "stream") {
    const stream = approvalStream(facts);
    return stream
      ? approvalTargetRoute(org, { type, id: stream.name, streamType: stream.type })
      : null;
  }
  if (!id || !type) return null;
  return approvalTargetRoute(org, { type, id, name: approvalOpenName(facts), folder });
}

// Only a same-origin link: the record is model-influenced, and Open never leaves the app.
function createdTo(
  facts: ApprovalBlockData,
  item: ApprovalResultItem,
  org: string,
): RouteLocationRaw | null {
  if (item.link) {
    try {
      const url = new URL(item.link, window.location.origin);
      // A pathname of "//host" would be a protocol-relative href off the app.
      const path = "/" + url.pathname.replace(/^\/+/, "");
      if (url.origin === window.location.origin) return path + url.search + url.hash;
    } catch {
      // An unparsable link falls through to the id.
    }
  }
  const type = item.type || facts.targets?.[0]?.type;
  return item.id && type
    ? approvalTargetRoute(org, {
        type,
        id: item.id,
        name: item.name,
        folder: approvalFolderId(facts) ?? undefined,
      })
    : null;
}
