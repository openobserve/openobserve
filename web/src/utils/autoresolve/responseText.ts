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

import type {
  AutoResolveEntityRef,
  AutoResolveOption,
  AutoResolvePlanTarget,
  AutoResolveResponseEntity,
  AutoResolveResponseRun,
  AutoResolveRunState,
} from "@/services/autoresolve";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import type { IconName } from "@/lib/core/Icon/OIcon.types";
import { formatRelativeCompact } from "@/utils/formatters";

/** What a response panel sits on; its sentences name it. */
export type ResponseRecord = "case" | "incident";

/** A case's response state, as one word the list line and the header chip share. */
export type ResponseState = "needs_approval" | "running" | "failed";

/** The one chip a case header shows, by severity: a failure outranks waiting, waiting outranks work. */
export type CaseStateChip =
  "responseFailed" | "analysisFailed" | "needsApproval" | "responseRunning" | "analyzing";

/** The server's cap on a decline or unblock reason. */
export const MAX_REASON_CHARS = 500;

const ENTITY_NOUNS = new Set(["ip", "user", "host"]);
const FAILED_RUN: ReadonlySet<AutoResolveRunState> = new Set(["failed", "step_failed"]);
// A change step in any other state ran, and a failed one may have changed something first.
const NOT_STARTED: ReadonlySet<string> = new Set([
  "proposed",
  "approved",
  "held",
  "not_run",
  "superseded",
]);

/** The key of a sentence worded for a case or for an incident. */
export const recordKey = (record: ResponseRecord, leaf: string) =>
  record === "case" ? `autoresolve.response.case.${leaf}` : `autoresolve.incident.${leaf}`;

/** "IP", "IPs", "user", …; an unknown kind reads as a generic noun. */
export const entityNoun = (kind: string | null | undefined, count: number, t: TranslateFn) =>
  t(`autoresolve.response.noun.${ENTITY_NOUNS.has(kind ?? "") ? kind : "other"}`, count);

/** The kind every entity shares, else null. */
export const sharedKind = (entities: readonly AutoResolveEntityRef[]): string | null => {
  const kinds = new Set(entities.map((e) => e.kind));
  return kinds.size === 1 ? [...kinds][0] : null;
};

/** The response state its runs give: a live run's, else a failure of the newest run. */
export function responseState(runs: readonly AutoResolveResponseRun[]): ResponseState | null {
  const live = runs.filter((r) => r.live);
  if (live.some((r) => r.state === "waiting_approval")) return "needs_approval";
  if (live.length) return "running";
  return runs[0] && FAILED_RUN.has(runs[0].state) ? "failed" : null;
}

/** The header chip for an analysis state and a response state, by the precedence above. */
export function caseStateChip(
  analysis: "running" | "failed" | null,
  response: ResponseState | null,
): CaseStateChip | null {
  if (response === "failed") return "responseFailed";
  if (analysis === "failed") return "analysisFailed";
  if (response === "needs_approval") return "needsApproval";
  if (response === "running") return "responseRunning";
  return analysis === "running" ? "analyzing" : null;
}

/** The checkbox under a plan whose every change acts on one entity of the run; null when not offered. */
export function keepBlockingText(
  option: AutoResolveOption,
  t: TranslateFn,
): { label: I18nText; hint: I18nText } | null {
  if (!option.keep_blocking) return null;
  // Plan titles lead with their action ("Block …", "Disable …"), so its first word is the verb.
  const first = option.title.trim().split(/\s+/)[0] ?? "";
  const verb = /^\p{L}+$/u.test(first)
    ? raw(first.toLocaleLowerCase())
    : t("autoresolve.response.keep.verb");
  const mcps = [...new Set(option.steps.map((s) => s.connection.name))];
  return {
    label: t("autoresolve.response.keep.label", {
      verb,
      nouns: entityNoun(option.keep_blocking, 2, t),
    }),
    hint: t("autoresolve.response.keep.hint", { mcp: raw(mcps.join(", ")) }),
  };
}

export type EntityTone = "warning" | "error" | "neutral";

/** One entity's status line: its words, its icon and its severity tone. */
export function entityStatus(
  entity: AutoResolveResponseEntity,
  t: TranslateFn,
  nowMs: number,
): { text: I18nText; icon: IconName; tone: EntityTone } {
  const ago = raw(formatRelativeCompact(entity.at_us / 1000, nowMs));
  switch (entity.status) {
    case "proposed":
      return {
        text: t("autoresolve.response.status.proposed"),
        icon: "hourglass-empty",
        tone: "warning",
      };
    case "approved":
      return { text: t("autoresolve.response.status.approved"), icon: "check", tone: "neutral" };
    case "submitted":
      return { text: t("autoresolve.response.status.submitted"), icon: "sync", tone: "neutral" };
    case "blocked":
      return {
        text: t("autoresolve.response.status.blocked", { ago }),
        icon: "block",
        tone: "neutral",
      };
    case "declined":
      return {
        text: t("autoresolve.response.status.declined"),
        icon: "do-not-disturb-on",
        tone: "neutral",
      };
    case "failed":
      return {
        text: t("autoresolve.response.status.failed"),
        icon: "error-outline",
        tone: "error",
      };
    case "elsewhere": {
      const title = raw(entity.home_title ?? "");
      if (heldBlocked(entity)) {
        return {
          text: t("autoresolve.response.status.elsewhere", { title }),
          icon: "block",
          tone: "neutral",
        };
      }
      const stage = heldStage(entity, t);
      if (!stage) {
        return {
          text: t("autoresolve.response.status.elsewhereHandled", { title }),
          icon: "sync",
          tone: "neutral",
        };
      }
      return {
        ...stage,
        text: t("autoresolve.response.status.elsewhereHeld", { title, state: stage.text }),
      };
    }
    case "skipped":
      return {
        text: t("autoresolve.response.status.skipped", { list: raw(entity.allowlist ?? "") }),
        icon: "remove-circle-outline",
        tone: "neutral",
      };
    default:
      return { text: raw(String(entity.status)), icon: "info-outline", tone: "neutral" };
  }
}

/** An `elsewhere` entity whose other case confirmed the block; any other one is still being handled. */
export const heldBlocked = (entity: AutoResolveResponseEntity): boolean =>
  entity.status === "elsewhere" && entity.held_status === "blocked";

/** Where the other case's unfinished run stands with an entity it holds; null without a stage. */
export function heldStage(
  entity: AutoResolveResponseEntity,
  t: TranslateFn,
): { text: I18nText; icon: IconName; tone: EntityTone } | null {
  // No status: the holding run's chosen change does not name this value, so it has no stage.
  if (entity.held_status == null) return null;
  switch (entity.held_status) {
    case "proposed":
      return {
        text: t("autoresolve.response.status.held.waiting"),
        icon: "hourglass-empty",
        tone: "warning",
      };
    case "approved":
    case "submitted":
      return {
        text: t("autoresolve.response.status.held.submitted"),
        icon: "sync",
        tone: "neutral",
      };
    default:
      return {
        text: t("autoresolve.response.status.held.planning"),
        icon: "sync",
        tone: "neutral",
      };
  }
}

const OVERRIDDEN: ReadonlySet<AutoResolvePlanTarget["state"]> = new Set([
  "declined",
  "unblocked",
  "allowlisted",
  "elsewhere",
]);

/** Whether a person's decision or another case's live run speaks against acting on the target. */
export const overriddenTarget = (target: AutoResolvePlanTarget): boolean =>
  OVERRIDDEN.has(target.state);

/** Why a plan target is not simply one of the run's own, with its tone; null for an own one. */
export function targetNote(
  target: AutoResolvePlanTarget,
  t: TranslateFn,
): { text: I18nText; tone: EntityTone } | null {
  const tone: EntityTone = overriddenTarget(target) ? "warning" : "neutral";
  const title = raw(target.incident_title || target.incident_id || "");
  const key = (leaf: string) => `autoresolve.response.target.${leaf}`;
  switch (target.state) {
    case "own":
      return null;
    case "allowlisted":
      return { text: t(key("allowlisted"), { list: raw(target.allowlist ?? "") }), tone };
    case "elsewhere":
    case "blocked":
      return { text: t(key(target.state), { title }), tone };
    case "declined":
    case "unblocked":
      return { text: t(key(target.state)), tone };
    default:
      return { text: t(key("other")), tone };
  }
}

/** Whether any change step of the run started, so a failure may have changed something. */
export const changeStarted = (steps: readonly { kind: string; state: string }[]): boolean =>
  steps.some((s) => s.kind === "change" && !NOT_STARTED.has(s.state));

/** The event types a response writes on its case's and incident's timeline. */
export const RESPONSE_EVENT_TYPES = new Set([
  "autoresolve_proposed",
  "autoresolve_decided",
  "autoresolve_ended",
]);

/** The events without the standing approval of a run whose end says no change step started; its
 * failure line says what happened. */
export function withoutUnranApprovals<T extends { type?: string; data?: unknown }>(
  events: readonly T[],
): T[] {
  const data = (e: T) => (e.data ?? {}) as Record<string, unknown>;
  const unran = new Set(
    events
      .filter((e) => e.type === "autoresolve_ended" && data(e).change_started === false)
      .map((e) => String(data(e).run_id ?? "")),
  );
  return events.filter(
    (e) =>
      !(
        e.type === "autoresolve_decided" &&
        data(e).reason === "standing_approval" &&
        unran.has(String(data(e).run_id ?? ""))
      ),
  );
}

/** One response event as words: its key, params, tone, icon and any reason a person gave for declining. */
export function responseEvent(event: { type?: string; data?: unknown }): {
  key: string;
  params: Record<string, string>;
  tone: EntityTone | "success";
  icon: IconName;
  reason?: string;
  runId?: string;
  entities: AutoResolveEntityRef[];
} {
  const d = (event.data ?? {}) as Record<string, any>;
  const entities: AutoResolveEntityRef[] = Array.isArray(d.entities) ? d.entities : [];
  const about = { entities, ...(d.run_id ? { runId: String(d.run_id) } : {}) };
  return { ...responseWords(event.type, d, entities), ...about };
}

/** The words, tone and icon of one response event. */
function responseWords(
  type: string | undefined,
  d: Record<string, any>,
  entities: AutoResolveEntityRef[],
): {
  key: string;
  params: Record<string, string>;
  tone: EntityTone | "success";
  icon: IconName;
  reason?: string;
} {
  const values = entities
    .map((e) => String(e?.value ?? ""))
    .filter(Boolean)
    .join(", ");
  const by = String(d.by ?? "");
  const key = (leaf: string) => `autoresolve.response.event.${leaf}`;
  if (type === "autoresolve_proposed") {
    return {
      key: key(values ? "proposed" : "proposedNone"),
      params: { values },
      tone: "warning",
      icon: "hourglass-empty",
    };
  }
  if (type === "autoresolve_decided") {
    const reason = String(d.reason ?? "");
    if (d.approved) {
      const leaf = reason === "standing_approval" ? "autoApproved" : "approved";
      return { key: key(leaf), params: { by }, tone: "success", icon: "check" };
    }
    const system: string | undefined = (
      { case_closed: "caseClosed", lapsed: "lapsed", standing_stopped: "stopped" } as Record<
        string,
        string
      >
    )[reason];
    // Any other reason is the text the person wrote when declining.
    const written = system ? "" : reason.trim();
    return {
      key: key(system ?? "declined"),
      params: written ? { by, reason: written } : { by },
      tone: "neutral",
      icon: "do-not-disturb-on",
      ...(written ? { reason: written } : {}),
    };
  }
  const verdict = String(d.verdict ?? "");
  if (verdict === "skipped") {
    return {
      key: key("skipped"),
      params: { values, list: String(d.allowlist ?? "") },
      tone: "neutral",
      icon: "remove-circle-outline",
    };
  }
  if (FAILED_RUN.has(verdict as AutoResolveRunState)) {
    return {
      key: key(values ? "failed" : "failedNone"),
      params: { values },
      tone: "error",
      icon: "error-outline",
    };
  }
  if (verdict === "worked") {
    return {
      key: key(values ? "worked" : "workedNone"),
      params: { values },
      tone: "success",
      icon: "block",
    };
  }
  return { key: key("ended"), params: { values }, tone: "neutral", icon: "info-outline" };
}
