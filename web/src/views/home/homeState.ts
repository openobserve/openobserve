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

import type { LocationQuery } from "vue-router";

import type { CreditMode, GateCode } from "@/composables/assistant/pure";
import type { HomePeriod } from "@/composables/contextProviders/homeContextProvider";

const CHAT_GATES: ReadonlySet<GateCode> = new Set(["available", "unhealthy"]);

/** The Chats column beside Home's hero and beside a chat open on Home, so both draw one rail. */
export const HOME_RAIL_CLASS =
  "border-border-subtle bg-surface-base/40 h-full min-h-0 w-64 shrink-0 border-e";

const HIDDEN_GATES: ReadonlySet<GateCode> = new Set([
  "not_entitled",
  "not_configured",
  "off_for_org",
  "no_permission",
]);

const PERIOD_PATTERN = /^\d+[smhdwM]$/;
const INTEGER = /^\d+$/;

const PERIOD_UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
  M: 2_592_000_000,
};

/** What Home can offer: the agent, the agent out of credits, no agent here, or the Open Source build. */
export type AgentHomeState = "loading" | "ai" | "budget" | "noai" | "oss";

/** Why the Ask box is unavailable; null while the agent can answer. */
export type AskOffReason =
  "budget" | "oss" | "not_entitled" | "not_configured" | "off_for_org" | "no_permission";

export interface AgentHomeInput {
  gate: GateCode;
  creditMode: CreditMode | null;
  isEnterprise: boolean;
  isCloud: boolean;
}

/** Hidden: no assistant here (Open Source, AI off, not permitted). Default: the tab Home opens on. */
export type AiTabMode = "hidden" | "default";

export interface AiTabInput {
  gate: GateCode;
  isEnterprise: boolean;
  isCloud: boolean;
  /** The feature menu state: `hidden` when the config turns AI off, `locked` when the license lacks it. */
  menu: "hidden" | "locked" | "enabled" | string;
  /** False until the full config has arrived, so `menu` cannot be trusted yet. */
  configLoaded: boolean;
  /** The role may list its chats though not chat, so they stay readable. */
  readsHistory?: boolean;
}

/** The Overview's range as the picker emits it; absolute bounds in microseconds. */
export type HomeRange =
  { type: "relative"; period: string } | { type: "absolute"; from: number; to: number };

/** What the `home` route query restores: the range. */
export interface HomeUrlState {
  range: HomeRange | null;
}

/** The gates whose chats Home's rail lists, and a role that may only read its chats. */
export function railGate(gate: GateCode, readsHistory = false): boolean {
  return CHAT_GATES.has(gate) || historyOnly(gate, readsHistory);
}

/** A role that may list its chats but not chat: its chats show read-only. */
export function historyOnly(gate: GateCode, readsHistory: boolean): boolean {
  return gate === "no_permission" && readsHistory;
}

export function agentHomeState(input: AgentHomeInput): AgentHomeState {
  if (!input.isEnterprise && !input.isCloud) return "oss";
  if (input.gate === "loading") return "loading";
  if (CHAT_GATES.has(input.gate)) return input.creditMode === "exhausted" ? "budget" : "ai";
  return "noai";
}

export function askOffReason(input: AgentHomeInput): AskOffReason | null {
  const state = agentHomeState(input);
  if (state === "ai" || state === "loading") return null;
  if (state === "budget" || state === "oss") return state;
  return input.gate as Exclude<AskOffReason, "budget" | "oss">;
}

/** Where the AI Assistant tab sits; a loading gate keeps it only while the config is unknown, so a known AI-off never shows it. */
export function aiTabMode(input: AiTabInput): AiTabMode {
  if (!input.isEnterprise && !input.isCloud) return "hidden";
  if (input.menu === "locked") return "default";
  if (input.gate === "loading" && !input.configLoaded) return "default";
  if (input.menu === "hidden") return "hidden";
  return gateHidesAiTab(input.gate, input.readsHistory) ? "hidden" : "default";
}

/** True when the gate itself, not a config still loading, keeps the AI tab away. */
export function gateHidesAiTab(gate: GateCode, readsHistory = false): boolean {
  return HIDDEN_GATES.has(gate) && !historyOnly(gate, readsHistory);
}

/** Reads `period` or `from` + `to`; a malformed value restores nothing. */
export function readHomeUrl(query: LocationQuery): HomeUrlState {
  return { range: rangeOf(query) };
}

function single(value: LocationQuery[string] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first !== "" ? first : null;
}

function rangeOf(query: LocationQuery): HomeRange | null {
  const period = single(query.period);
  const from = single(query.from);
  const to = single(query.to);
  if (period !== null) {
    return from === null && to === null && PERIOD_PATTERN.test(period)
      ? { type: "relative", period }
      : null;
  }
  if (from === null || to === null || !INTEGER.test(from) || !INTEGER.test(to)) return null;
  const start = Number(from);
  const end = Number(to);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end) return null;
  return { type: "absolute", from: start, to: end };
}

/** Milliseconds of a relative period such as `15m` or `24h`; an unreadable one is 15 minutes. */
export function periodToMs(period: string): number {
  const match = /^(\d+)([smhdwM])$/.exec(period);
  return match ? Number(match[1]) * PERIOD_UNIT_MS[match[2]] : 15 * 60_000;
}

/** The period the assistant reads a relative Home range as; `null` for an absolute one. */
export function homePeriodOf(range: HomeRange): HomePeriod | null {
  return range.type === "relative" ? { period: range.period, ms: periodToMs(range.period) } : null;
}

/** A thread on Home follows only a range the URL names; without one it reads the assistant's default window. */
export function threadPeriodOf(query: LocationQuery): HomePeriod | null {
  const range = readHomeUrl(query).range;
  return range ? homePeriodOf(range) : null;
}
