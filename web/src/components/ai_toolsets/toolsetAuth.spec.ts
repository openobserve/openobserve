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

import { describe, expect, it } from "vitest";

import {
  authFromData,
  authPayload,
  authReady,
  connectionOf,
  sentHeaderRows,
  usesClientCredentials,
  usesSharedApp,
} from "./toolsetAuth";

const CODE = {
  type: "oauth_authorization_code",
  authorize_url: "https://idp.example/authorize",
  token_url: "https://idp.example/token",
  client_id: "app",
  client_secret: "***",
  scope: "read",
  connected_as: "bot",
  expires_at: 1,
  access_token: "***",
  refresh_token: "***",
};

describe("toolsetAuth authorization code", () => {
  it("loads the admin fields and leaves the server-owned ones out", () => {
    const auth = authFromData(CODE);
    expect(auth).toMatchObject({ type: "oauth_authorization_code", client_id: "app" });
    expect(JSON.stringify(auth)).not.toMatch(/connected_as|expires_at|access_token|refresh_token/);
  });

  it("serializes the admin fields only, with extra keys kept", () => {
    const auth = { ...authFromData(CODE), extra: { extra_params: { a: "***" } } };
    expect(authPayload(auth)).toEqual({
      type: "oauth_authorization_code",
      authorize_url: "https://idp.example/authorize",
      token_url: "https://idp.example/token",
      client_id: "app",
      client_secret: "***",
      scope: "read",
      extra_params: { a: "***" },
    });
  });

  it("is not client credentials, but still sets Authorization itself", () => {
    const auth = authFromData(CODE);
    expect(usesClientCredentials(auth)).toBe(false);
    const rows = [
      { key: "Authorization", value: "" },
      { key: "X", value: "1" },
    ];
    expect(sentHeaderRows(rows, auth)).toEqual([{ key: "X", value: "1" }]);
  });

  it("is ready only with both https URLs and a secret", () => {
    const auth = authFromData(CODE);
    expect(authReady(auth)).toBe(true);
    expect(authReady({ ...auth, authorize_url: "http://idp.example/a" })).toBe(false);
    expect(authReady({ ...auth, client_secret: "" })).toBe(false);
  });

  it("reads the connection from the server-owned fields", () => {
    expect(connectionOf(CODE)).toEqual({ connectedAs: "bot" });
    expect(connectionOf({ ...CODE, connected_as: undefined, access_token: undefined })).toEqual({
      connectedAs: null,
    });
    const { connected_as: _a, access_token: _b, refresh_token: _c, ...idle } = CODE;
    expect(connectionOf(idle)).toBeNull();
    expect(connectionOf({ type: "oauth_client_credentials", access_token: "x" })).toBeNull();
  });
});

describe("toolsetAuth shared app", () => {
  const SHARED = { type: "oauth_authorization_code", app: "shared", access_token: "***" };

  it("reads the choice from the stored app key", () => {
    expect(usesSharedApp(authFromData(SHARED))).toBe(true);
    expect(usesSharedApp(authFromData({ ...SHARED, app: "own" }))).toBe(false);
    expect(usesSharedApp(authFromData(CODE))).toBe(false);
    expect(usesSharedApp({ type: "oauth_client_credentials", extra: { app: "shared" } })).toBe(
      false,
    );
  });

  it("sends the type and the app only, even with client fields still in the form", () => {
    const auth = { ...authFromData(CODE), extra: { app: "shared", extra_params: { a: "b" } } };
    expect(authPayload(auth)).toEqual({ type: "oauth_authorization_code", app: "shared" });
  });

  it("is ready without any client field", () => {
    expect(authReady(authFromData(SHARED))).toBe(true);
  });
});
