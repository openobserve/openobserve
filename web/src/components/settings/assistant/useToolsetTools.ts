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

import { computed, ref, watch, type Ref } from "vue";

import {
  prefillFromDiscovery,
  removeEntry,
  type DiscoveredTool,
  type OtherEntry,
  type ToolLists,
} from "@/components/ai_toolsets/toolPicker";
import {
  CLIENT_CREDENTIALS,
  authPayload,
  authReady,
  sameUrl,
  usesAuthorizationCode,
  usesSharedApp,
} from "@/components/ai_toolsets/toolsetAuth";
import aiToolsetsService from "@/services/ai_toolsets";

import {
  SECRET_MASK,
  activeMcp,
  withExtraParams,
  type SecretRow,
  type ToolsetFormValues,
} from "./AssistantToolsetForm.schema";

type Mcp = ToolsetFormValues["mcp"];

export type DiscoveryStatus = "idle" | "loading" | "ok" | "failed";

/** A row's value as a discovery sends it: a kept secret goes as the mask, merged by id. */
const sentValue = (row: SecretRow) => (row.state === "unchanged" ? SECRET_MASK : (row.value ?? ""));

function rowMap(rows: SecretRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (key) out[key] = sentValue(row);
  }
  return out;
}

const headerMap = (mcp: Mcp) => rowMap(mcp.headers);

function authOf(mcp: Mcp) {
  return authPayload({
    ...mcp.auth,
    client_secret: sentValue(mcp.auth.secret),
    extra: withExtraParams(mcp.auth.extra, rowMap(mcp.auth.params)),
  });
}

/** Every row, half-typed ones included, so typing anywhere voids a result in flight. */
export function discoveryKey(chosen: Mcp): string {
  const mcp = activeMcp(chosen);
  return JSON.stringify([
    mcp.url,
    Number(mcp.timeout_seconds) || 30,
    mcp.headers.map((row) => [row.key, row.state, row.value ?? ""]),
    authOf(mcp) ?? "",
  ]);
}

const sameConnection = (a: Mcp, b: Mcp): boolean =>
  sameUrl(a.url, b.url) &&
  usesSharedApp(a.auth) === usesSharedApp(b.auth) &&
  (usesSharedApp(a.auth) ||
    (sameUrl(a.auth.authorize_url, b.auth.authorize_url) &&
      sameUrl(a.auth.token_url, b.auth.token_url) &&
      a.auth.client_id.trim() === b.auth.client_id.trim() &&
      a.auth.scope.trim() === b.auth.scope.trim()));

/** Every credential is filled in, so a discovery never runs on half-typed ones.
 * `saved`: authorization-code discovery uses the saved connection, so only its saved settings. */
export function readyToDiscover(chosen: Mcp, savedMcp?: Mcp | null): boolean {
  const mcp = activeMcp(chosen);
  const saved = savedMcp && activeMcp(savedMcp);
  const secret = sentValue(mcp.auth.secret);
  return (
    !!mcp.url.trim() &&
    (mcp.method !== CLIENT_CREDENTIALS || !!mcp.auth.client_id.trim()) &&
    (!usesAuthorizationCode(mcp.auth) || (!!saved && sameConnection(mcp, saved))) &&
    authReady({ ...mcp.auth, client_secret: secret }) &&
    [...mcp.headers, ...mcp.auth.params].every((row) => !row.key.trim() === !sentValue(row))
  );
}

/** The org's own form lists, unless a current discovery spells out what is shown. */
function formLists(mcp: Mcp): ToolLists {
  return { allowed: mcp.allowed_tools, blocked: mcp.blocked_tools, write: mcp.write_tools };
}

/** Lists the server's tools through `_discover` and keeps the picker's lists in the form. */
export function useToolsetTools(options: {
  org: string;
  editId: () => string | undefined;
  mcp: Ref<Mcp>;
  /** The saved form of a toolset that holds an authorization-code connection. */
  connected?: () => Mcp | null | undefined;
  setLists: (lists: ToolLists) => void;
}) {
  const tools = ref<DiscoveredTool[] | null>(null);
  const status = ref<DiscoveryStatus>("idle");
  const error = ref("");
  // The request the last successful discovery made, and when it ran (microseconds).
  const verified = ref<{ key: string; at: number } | null>(null);
  let seq = 0;
  // A connection made or lost changes what a discovery runs as, so it voids the last one too.
  const requestKey = (mcp: Mcp) => discoveryKey(mcp) + (options.connected?.() ? "+connected" : "");

  const current = computed(
    () => !!tools.value && verified.value?.key === requestKey(options.mcp.value),
  );
  const lists = computed(() =>
    current.value
      ? prefillFromDiscovery(formLists(options.mcp.value), tools.value ?? [])
      : formLists(options.mcp.value),
  );

  // Any endpoint or connection change voids the request in flight and the tools shown.
  watch(
    () => requestKey(options.mcp.value),
    (key, previous) => {
      if (key === previous) return;
      seq++;
      tools.value = null;
      status.value = "idle";
      error.value = "";
    },
  );

  async function discover() {
    const mcp = activeMcp(options.mcp.value);
    if (!readyToDiscover(mcp, options.connected?.())) return;
    const key = requestKey(mcp);
    const auth = authOf(mcp);
    const config = {
      url: mcp.url,
      headers: headerMap(mcp),
      timeout_seconds: Number(mcp.timeout_seconds) || 30,
      ...(auth && !usesAuthorizationCode(mcp.auth) ? { auth } : {}),
    };
    const id = options.editId();
    // An override left out keeps the stored value, so headers only is sent as such. A connected
    // authorization-code toolset keeps its stored auth, which holds the token.
    const body = id
      ? {
          id,
          overrides: {
            ...(usesAuthorizationCode(mcp.auth) ? {} : { auth: { type: "headers" } }),
            ...config,
          },
        }
      : config;
    const mine = ++seq;
    status.value = "loading";
    try {
      const res = await aiToolsetsService.discover(options.org, body);
      if (mine !== seq) return;
      // Set before the tools, whose change is what makes the shown lists recompute.
      verified.value = { key, at: Date.now() * 1000 };
      tools.value = res.data?.tools ?? [];
      status.value = "ok";
      error.value = "";
    } catch (err) {
      if (mine !== seq) return;
      const res = (err as { response?: { data?: { message?: unknown } }; message?: string }) ?? {};
      tools.value = null;
      status.value = "failed";
      error.value =
        typeof res.response?.data?.message === "string"
          ? res.response.data.message.slice(0, 500)
          : "";
      if (verified.value?.key === key) verified.value = null;
    }
  }

  /** The `tools_verified_at` to save: only when the saved endpoint is the one listed. */
  function verifiedAt(mcp: Mcp): number | undefined {
    return verified.value?.key === requestKey(mcp) ? verified.value.at : undefined;
  }

  return {
    tools,
    status,
    error,
    current,
    lists,
    discover,
    verifiedAt,
    setLists: options.setLists,
    remove: (entry: OtherEntry) =>
      options.setLists(removeEntry(formLists(options.mcp.value), entry)),
  };
}
