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

export const TOOLSET_OAUTH_MESSAGE_TYPE = "o2-toolset-oauth" as const;

/**
 * The callback hands its result over this same-origin channel, not `window.opener`: a vendor page with
 * `Cross-Origin-Opener-Policy: same-origin` in the redirect chain cuts the popup off from its opener.
 */
export const TOOLSET_OAUTH_CHANNEL = "o2-toolset-oauth";

/** What the callback page tells the tab that opened it; `code` is empty when the vendor sent `error`. */
export interface ToolsetOAuthCallbackMessage {
  type: typeof TOOLSET_OAUTH_MESSAGE_TYPE;
  code: string;
  state: string;
  error?: string;
}

export const isToolsetOAuthCallbackMessage = (
  value: unknown,
): value is ToolsetOAuthCallbackMessage => {
  if (!value || typeof value !== "object") return false;
  const message = value as Record<string, unknown>;
  if (message.type !== TOOLSET_OAUTH_MESSAGE_TYPE) return false;
  // Every message, an error too, names its state: it is how the opener tells its own from other tabs'.
  if (typeof message.state !== "string" || message.state.length === 0) return false;
  if (typeof message.error === "string" && message.error.length > 0) return true;
  return typeof message.code === "string" && message.code.length > 0;
};
