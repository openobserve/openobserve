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

export const CLIENT_CREDENTIALS = "oauth_client_credentials";
export const AUTHORIZATION_CODE = "oauth_authorization_code";

/** Fields the server writes once an authorization-code toolset is connected; a save never sends them. */
const SERVER_OWNED = ["connected_as", "expires_at", "access_token", "refresh_token"];

/** An MCP toolset's OAuth settings as the form holds them; all empty is headers only. */
export interface ToolsetAuth {
  /** Absent or client credentials, unless the toolset's auth is the authorization-code type. */
  type?: string;
  authorize_url?: string;
  token_url?: string;
  client_id?: string;
  client_secret?: string;
  scope?: string;
  /** Stored keys this form doesn't edit (e.g. `extra_params`), sent back as they are; `app: "shared"` is the installation's app. */
  extra?: Record<string, any>;
}

interface HeaderRow {
  key?: string;
  value?: string | null;
}

export const emptyAuth = () => ({
  token_url: "",
  client_id: "",
  client_secret: "",
  scope: "",
  extra: {} as Record<string, any>,
});

export const usesAuthorizationCode = (auth: ToolsetAuth | null | undefined): boolean =>
  auth?.type === AUTHORIZATION_CODE;

/** The installation's shared OAuth app: the toolset holds no client fields of its own. */
export const usesSharedApp = (auth: ToolsetAuth | null | undefined): boolean =>
  usesAuthorizationCode(auth) && auth?.extra?.app === "shared";

/** The client id decides: a token URL alone is only what a preset filled in. */
export const usesClientCredentials = (auth: ToolsetAuth | null | undefined): boolean =>
  !usesAuthorizationCode(auth) && !!auth?.client_id?.trim();

/** Either OAuth type sets `Authorization` itself, so a header of that name is not sent. */
export const usesOAuth = (auth: ToolsetAuth | null | undefined): boolean =>
  usesAuthorizationCode(auth) || usesClientCredentials(auth);

/** Who the toolset is connected as, from the stored `auth`; `null` when it is not connected. */
export function connectionOf(
  stored: Record<string, any> | null | undefined,
): { connectedAs: string | null } | null {
  if (stored?.type !== AUTHORIZATION_CODE) return null;
  const connectedAs = typeof stored.connected_as === "string" ? stored.connected_as : null;
  return connectedAs || stored.access_token || stored.refresh_token ? { connectedAs } : null;
}

/** The stored `auth` in the form's shape; any other type is headers only. */
export function authFromData(stored: Record<string, any> | null | undefined) {
  if (stored?.type === AUTHORIZATION_CODE) {
    const {
      type: _type,
      authorize_url,
      token_url,
      client_id,
      client_secret,
      scope,
      ...rest
    } = stored;
    const extra = Object.fromEntries(
      Object.entries(rest).filter(([k]) => !SERVER_OWNED.includes(k)),
    );
    return {
      type: AUTHORIZATION_CODE,
      authorize_url: authorize_url ?? "",
      token_url: token_url ?? "",
      client_id: client_id ?? "",
      client_secret: client_secret ?? "",
      scope: scope ?? "",
      extra,
    };
  }
  const headersOnly = { ...emptyAuth(), type: CLIENT_CREDENTIALS, authorize_url: "" };
  if (stored?.type !== CLIENT_CREDENTIALS) return headersOnly;
  const { type: _type, token_url, client_id, client_secret, scope, ...extra } = stored;
  return {
    ...headersOnly,
    token_url: token_url ?? "",
    client_id: client_id ?? "",
    client_secret: client_secret ?? "",
    scope: scope ?? "",
    extra,
  };
}

/** The `auth` to send; `undefined` for headers only, as no `auth` means that. */
export function authPayload(auth: ToolsetAuth | null | undefined): Record<string, any> | undefined {
  if (!auth || !usesOAuth(auth)) return undefined;
  const scope = auth.scope?.trim();
  if (usesSharedApp(auth)) return { type: AUTHORIZATION_CODE, app: "shared" };
  if (usesAuthorizationCode(auth))
    return {
      ...(auth.extra ?? {}),
      type: AUTHORIZATION_CODE,
      authorize_url: auth.authorize_url?.trim() ?? "",
      token_url: auth.token_url?.trim() ?? "",
      client_id: auth.client_id?.trim() ?? "",
      client_secret: auth.client_secret ?? "",
      ...(scope ? { scope } : {}),
    };
  return {
    ...(auth.extra ?? {}),
    type: CLIENT_CREDENTIALS,
    token_url: auth.token_url?.trim() ?? "",
    client_id: auth.client_id?.trim() ?? "",
    client_secret: auth.client_secret ?? "",
    ...(scope ? { scope } : {}),
  };
}

export const isAuthorizationHeader = (row: HeaderRow): boolean =>
  (row.key ?? "").trim().toLowerCase() === "authorization";

/** The header rows a request carries: with client credentials, a preset's empty `Authorization` isn't one. */
export const sentHeaderRows = <T extends HeaderRow>(
  rows: T[] | undefined,
  auth: ToolsetAuth | null | undefined,
): T[] =>
  usesOAuth(auth)
    ? (rows ?? []).filter((row) => !isAuthorizationHeader(row) || !!row.value)
    : (rows ?? []);

export function isHttpsUrl(url: string | undefined): boolean {
  try {
    return new URL((url ?? "").trim()).protocol === "https:";
  } catch {
    return false;
  }
}

/** What the API shows for a stored secret; sent back, it keeps the stored value. */
export const REDACTED = "***";

/** The server's rule for keeping a stored secret: the whole URL, not just its host. */
export function sameUrl(a: string | undefined, b: string | undefined): boolean {
  try {
    return new URL(a ?? "").href === new URL(b ?? "").href;
  } catch {
    return false;
  }
}

/** Every field a token request needs is filled in, or none is in use. */
export const authReady = (auth: ToolsetAuth | null | undefined): boolean =>
  usesSharedApp(auth)
    ? true
    : usesAuthorizationCode(auth)
      ? isHttpsUrl(auth?.authorize_url) &&
        isHttpsUrl(auth?.token_url) &&
        !!auth?.client_secret?.trim()
      : usesClientCredentials(auth)
        ? isHttpsUrl(auth?.token_url) && !!auth?.client_secret?.trim()
        : !auth?.client_secret?.trim();
