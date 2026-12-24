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

import { toolsetBadges, type ToolsetBadge } from "@/components/ai_toolsets/toolPicker";
import {
  defaultParams,
  renderUrl,
  type AuthMethod,
  type Preset,
  type PresetAuthOption,
} from "@/components/ai_toolsets/presets";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import type { ToolsetKind } from "@/services/ai_toolsets";
import type { I18nKey } from "@/types/i18n";

export type ToolsetKindId = ToolsetKind;

/** An OAuth sign-in's token refresh that is running, retrying after a failure, or has failed. */
export type ToolsetRefresh = "refreshing" | "retrying" | "failed";

/** An OAuth sign-in that is gone: rejected by the vendor, or never made or disconnected. */
export type ToolsetSignIn = "reconnect" | "unconnected";

export type ToolsetHealth =
  "ok" | "failing" | "never" | "disabled" | ToolsetRefresh | ToolsetSignIn;

/** One toolset as the list shows it; the health fields are present only on a server that reports them. */
export interface ToolsetRow {
  id: string;
  name: string;
  kind: ToolsetKindId;
  description: string;
  /** The name the agent calls it by, as the server reports it. */
  agentName: string;
  /** Its name collides with an older toolset's, so only a rename lets the agent update its memory. */
  renameNeeded?: boolean;
  enabled?: boolean;
  health?: "ok" | "failing" | "never";
  /** Shown instead of the health while the sign-in's refresh is not OK. */
  refresh?: ToolsetRefresh;
  /** Shown instead of the health while the OAuth sign-in is missing. */
  signIn?: ToolsetSignIn;
  failingSince?: number;
  lastError?: string;
  lastUsedAt?: number;
  /** Kept out of super-cluster replication. */
  regionOnly?: boolean;
  /** A secret it names has no value in this region, as a replicated toolset has. */
  needsCredentials?: boolean;
  /** MCP only: what its tool lists and listing say, e.g. every tool offered. */
  badges?: ToolsetBadge[];
  /** The redacted stored config, which a preset review compares with the shipped preset. */
  data?: Record<string, unknown>;
}

export const MAX_TOOLSETS = 1000;

const MAX_TEXT = 500;

const MAX_AGENT_NAME = 64;

const SERVER_STATES: Record<string, ToolsetRow["health"]> = {
  ok: "ok",
  failing: "failing",
  never_used: "never",
};

const REFRESH_STATES: Record<string, ToolsetRefresh> = {
  refreshing: "refreshing",
  retrying: "retrying",
  failed: "failed",
};

const SIGN_IN_STATES: Record<string, ToolsetSignIn> = {
  reconnect_required: "reconnect",
  app_changed: "reconnect",
  not_connected: "unconnected",
};

/** How the list shows a missing sign-in. */
export const SIGN_IN_TAGS: Record<ToolsetSignIn, { variant: BadgeVariant; key: I18nKey }> = {
  reconnect: { variant: "error-soft", key: "assistant.toolsets.status.reconnectRequired" },
  unconnected: { variant: "default-outline", key: "aiToolset.oauth.notConnected" },
};

/** How the list and the sign-in panel show each refresh state. */
export const REFRESH_TAGS: Record<ToolsetRefresh, { variant: BadgeVariant; key: I18nKey }> = {
  refreshing: { variant: "default-outline", key: "assistant.toolsets.status.refreshing" },
  retrying: { variant: "warning-soft", key: "assistant.toolsets.status.refreshRetrying" },
  failed: { variant: "error-soft", key: "assistant.toolsets.status.refreshFailed" },
};

export const KIND_LABEL_KEYS: Record<ToolsetKindId, I18nKey> = {
  mcp: "assistant.toolsets.kinds.mcp",
  skill: "assistant.toolsets.kinds.skill",
  generic: "assistant.toolsets.kinds.generic",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.length <= MAX_TEXT ? value : undefined;

const time = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

/** The MCP URL a shared app serves, or `null` when the preset can't share one (the server's rule). */
export function sharedAppUrl(preset: Preset | null | undefined): string | null {
  const code = presetOAuthCode(preset);
  if (!preset?.url_template || !code?.authorize_url || !code.token_url) return null;
  if (presetAuthOption(preset, "headers")) return null;
  const params = defaultParams(preset);
  const url = renderUrl(preset.url_template, params);
  const complete = (preset.url_template.match(/\{(\w+)\}/g) ?? []).every(
    (name) => !!params[name.slice(1, -1)],
  );
  return complete ? url : null;
}

/** The name the agent sees, computed exactly as the server does so previews and clashes match. */
export function agentNameOf(name: string): string {
  const folded = Array.from(name, (c) => {
    const lo = c.length === 1 && c >= "A" && c <= "Z" ? c.toLowerCase() : c;
    return /^[a-z0-9]$/.test(lo) ? lo : "-";
  })
    .join("")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return Array.from(folded).slice(0, MAX_AGENT_NAME).join("") || "toolset";
}

/** Server rows are untrusted: unknown kinds, oversize text and non-string ids drop the row. */
export function parseToolsetRows(list: unknown): ToolsetRow[] {
  if (!Array.isArray(list)) return [];
  return list
    .slice(0, MAX_TOOLSETS)
    .map(parseToolsetRow)
    .filter((row): row is ToolsetRow => row !== null);
}

function parseToolsetRow(value: unknown): ToolsetRow | null {
  if (!isRecord(value)) return null;
  const id = text(value.id);
  const name = text(value.name);
  const kind = text(value.kind);
  if (!id || !name || !kind || !Object.hasOwn(KIND_LABEL_KEYS, kind)) return null;
  const row: ToolsetRow = {
    id,
    name,
    kind: kind as ToolsetKindId,
    description: text(value.description) ?? "",
    agentName: text(value.agent_name) || agentNameOf(name),
  };
  if (value.rename_needed === true) row.renameNeeded = true;
  if (typeof value.enabled === "boolean") row.enabled = value.enabled;
  if (value.region_only === true) row.regionOnly = true;
  if (value.needs_credentials === true) row.needsCredentials = true;
  if (isRecord(value.data)) {
    row.data = value.data;
    if (row.kind === "mcp") row.badges = toolsetBadges(value.data);
  }
  readStatus(row, value.status);
  row.lastUsedAt = time(value.last_used_at);
  return row;
}

/** `status` is `{state, since, last_error}`; `disabled` follows the enable flag instead. */
function readStatus(row: ToolsetRow, status: unknown): void {
  if (!isRecord(status) || typeof status.state !== "string") return;
  if (status.state === "disabled") {
    row.enabled ??= false;
    return;
  }
  const refresh = refreshOf(status);
  if (refresh) row.refresh = refresh;
  const signIn = signInOf(status);
  if (signIn) row.signIn = signIn;
  const health = SERVER_STATES[status.state];
  if (!health) return;
  row.health = health;
  if (health !== "failing") return;
  row.failingSince = time(status.since);
  row.lastError = text(status.last_error);
}

/** The refresh state in a toolset's `status.connection`; OK and the sign-in states are not one. */
export function refreshOf(status: unknown): ToolsetRefresh | undefined {
  if (!isRecord(status) || typeof status.connection !== "string") return undefined;
  return Object.hasOwn(REFRESH_STATES, status.connection)
    ? REFRESH_STATES[status.connection]
    : undefined;
}

/** The missing sign-in in a toolset's `status.connection`: reconnect required or not connected. */
export function signInOf(status: unknown): ToolsetSignIn | undefined {
  if (!isRecord(status) || typeof status.connection !== "string") return undefined;
  return Object.hasOwn(SIGN_IN_STATES, status.connection)
    ? SIGN_IN_STATES[status.connection]
    : undefined;
}

/** The server reports health when any record carries its status or its enable flag. */
export function hasToolsetHealth(rows: ToolsetRow[]): boolean {
  return rows.some((row) => row.enabled !== undefined || row.health !== undefined);
}

/** Never inferred from `last_used_at`: a used toolset may be failing now. */
export function healthOf(row: ToolsetRow): ToolsetHealth {
  if (row.enabled === false) return "disabled";
  return row.refresh ?? row.signIn ?? row.health ?? "never";
}

/** Search covers the label a person reads for the kind, not its raw id. */
export function matchesToolset(row: ToolsetRow, query: string, kindLabel: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [row.name, row.description, kindLabel].some((field) => field.toLowerCase().includes(q));
}

/** A preset's methods in its own order; the first is the default. */
export const presetAuthOptions = (preset: Preset | null | undefined): PresetAuthOption[] =>
  preset?.auth_options ?? [];

const presetAuthOption = <T extends AuthMethod>(
  preset: Preset | null | undefined,
  type: T,
): Extract<PresetAuthOption, { type: T }> | undefined =>
  presetAuthOptions(preset).find(
    (option): option is Extract<PresetAuthOption, { type: T }> => option.type === type,
  );

/** The authorization-code defaults of a preset; the one place they are read from the preset. */
export function presetOAuthCode(
  preset: Preset | null | undefined,
): { authorize_url?: string; token_url?: string; scope?: string } | undefined {
  const option = presetAuthOption(preset, "oauth_authorization_code");
  if (!option) return undefined;
  const { authorize_url, token_url, scope } = option;
  return { authorize_url, token_url, scope };
}

export function presetOAuthClientCredentials(
  preset: Preset | null | undefined,
): { token_url?: string; scope?: string } | undefined {
  const option = presetAuthOption(preset, "oauth_client_credentials");
  return option && { token_url: option.token_url, scope: option.scope };
}

/** The method a stored `auth` was saved with; no `auth` means a static token. */
export function storedAuthMethod(auth: unknown): AuthMethod {
  const type = (auth as { type?: unknown } | null | undefined)?.type;
  return type === "oauth_authorization_code" || type === "oauth_client_credentials"
    ? type
    : "headers";
}
