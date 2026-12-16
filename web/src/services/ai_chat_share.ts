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
import analytics from "./product_analytics";
import type { StoredTurn } from "@/composables/assistant/pure";

export type ShareMode = "snapshot" | "live";
export type ShareVisibility = "org" | "public";

/** A share of a persisted chat, as the owner sees it. Times are microseconds. */
export interface ShareView {
  id: string;
  /** Omitted from the org-wide admin list, which must not hand out other members' links. */
  token?: string;
  url_path?: string;
  mode: ShareMode;
  visibility: ShareVisibility;
  snapshot_seq: number | null;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
  access_count: number;
  last_accessed_at: number | null;
  session_id: string;
  title: string;
  /** Tool inputs and outputs are hidden from viewers; only tool names show. */
  redact_tools: boolean;
  hide_attachments?: boolean;
  /** Set on the org-wide admin list only. */
  owner_name?: string;
  owner_email?: string;
}

/** A shared chat, as a viewer reads it. `turns` is absent when `not_modified`. */
export interface SharedChat {
  title: string;
  mode: ShareMode;
  seq: number;
  /** Changes whenever what the viewer sees changes; pass back as `known_version`. */
  state_version?: string;
  created_at: number;
  shared_at: number;
  owner_name?: string | null;
  redact_tools?: boolean;
  /** A turn of the source chat is still being generated. */
  active_turn?: boolean;
  turns?: StoredTurn[];
  not_modified: boolean;
  /** The earliest turns were dropped because the chat is too large to share in full. */
  truncated?: boolean;
  /** The owner org, on public reads only. */
  org_identifier?: string;
  /** The owner org's IANA zone, beside `org_identifier`. */
  org_timezone?: string;
  /** Tool steps whose stream this viewer cannot read, by `call_id`. */
  hidden?: Record<string, { reason: "stream_forbidden"; stream: string }>;
  /** Attachments were stripped from the shared turns. */
  hide_attachments?: boolean;
}

/** What a viewer already holds, so an unchanged share answers `not_modified`. */
export interface SharedChatKnown {
  seq: number;
  version?: string;
}

export interface CreateShareRequest {
  mode: ShareMode;
  visibility: ShareVisibility;
  /** Required for public links. */
  expires_in_secs?: number;
  redact_tools: boolean;
  /** Sent only when `/config` advertises `ai_share_redact_attachments`; older servers reject the field. */
  hide_attachments?: boolean;
}

export interface UpdateShareRequest {
  mode?: ShareMode;
  /** `null` makes an organization link never expire. */
  expires_in_secs?: number | null;
  refresh_snapshot?: boolean;
  redact_tools?: boolean;
  hide_attachments?: boolean;
}

export interface ForkResult {
  session_id: string;
  title: string;
  /** The shared turns the fork starts from, stored server-side. */
  seed?: { turns: StoredTurn[] };
}

const enc = encodeURIComponent;

const knownParams = (known?: SharedChatKnown) =>
  known
    ? { known_seq: known.seq, ...(known.version !== undefined && { known_version: known.version }) }
    : undefined;

const aiChatShare = {
  create: (org: string, sessionId: string, body: CreateShareRequest) =>
    http()
      // Every caller words a 403 itself (role or org policy), so no generic access notice joins it.
      .post<ShareView>(`/api/${enc(org)}/ai/chats/${enc(sessionId)}/shares`, body, {
        skipAccessToast: true,
      })
      .then((res) => {
        analytics.track("shared_chat_created", {
          mode: body.mode,
          visibility: body.visibility,
          redact_tools: body.redact_tools,
        });
        return res;
      }),

  listForChat: (org: string, sessionId: string) =>
    http().get<{ shares: ShareView[] }>(`/api/${enc(org)}/ai/chats/${enc(sessionId)}/shares`),

  listMine: (org: string) => http().get<{ shares: ShareView[] }>(`/api/${enc(org)}/ai/shares`),

  /** Every active share in the org; org admins only (403 otherwise). */
  listAll: (org: string) =>
    http().get<{ shares: ShareView[] }>(`/api/${enc(org)}/ai/shares`, { params: { all: true } }),

  update: (org: string, shareId: string, body: UpdateShareRequest) =>
    http()
      .patch<ShareView>(`/api/${enc(org)}/ai/shares/${enc(shareId)}`, body)
      .then((res) => {
        analytics.track("shared_chat_updated", {
          mode: body.mode,
          refresh_snapshot: !!body.refresh_snapshot,
          expiry_changed: body.expires_in_secs !== undefined,
          redact_tools: body.redact_tools,
        });
        return res;
      }),

  revoke: (org: string, shareId: string) =>
    http()
      .delete<{ revoked: boolean }>(`/api/${enc(org)}/ai/shares/${enc(shareId)}`)
      .then((res) => {
        analytics.track("shared_chat_revoked");
        return res;
      }),

  getShared: (org: string, token: string, known?: SharedChatKnown) =>
    http().get<SharedChat>(`/api/${enc(org)}/ai/shared/${enc(token)}`, {
      params: knownParams(known),
    }),

  // The server only accepts a JSON body here, which a cross-site form post cannot send.
  fork: (org: string, token: string) =>
    http()
      .post<ForkResult>(
        `/api/${enc(org)}/ai/shared/${enc(token)}/fork`,
        {},
        { headers: { "Content-Type": "application/json" } },
      )
      .then((res) => {
        analytics.track("shared_chat_forked");
        return res;
      }),

  /** The whole stored chat; without `limit` the server returns every turn. */
  chatTurns: (org: string, sessionId: string) =>
    http().get<{ turns?: unknown; has_more?: unknown }>(
      `/api/${enc(org)}/ai/chats/${enc(sessionId)}`,
    ),

  /** Titles a fork "(continued)" until the server names forks itself. */
  renameChat: (org: string, sessionId: string, title: string) =>
    http().patch<unknown>(`/api/${enc(org)}/ai/chats/${enc(sessionId)}`, { title }),

  getPublic: (token: string, known?: SharedChatKnown) =>
    http().get<SharedChat>(`/api/public/ai_chats/${enc(token)}`, {
      params: knownParams(known),
      anonymous: true,
    }),
};

export default aiChatShare;
