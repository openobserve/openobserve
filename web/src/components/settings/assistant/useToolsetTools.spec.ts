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

import { toolsetFormOf } from "./AssistantToolsetForm.schema";
import { readyToDiscover } from "./useToolsetTools";

const SAVED = "https://mcp.example/mcp";
const code = (url: string) => {
  const { mcp } = toolsetFormOf(
    {
      name: "pd",
      kind: "mcp",
      data: {
        url,
        auth: {
          type: "oauth_authorization_code",
          authorize_url: "https://idp.example/authorize",
          token_url: "https://idp.example/token",
          client_id: "app",
          client_secret: "***",
        },
      },
    },
    true,
  );
  return mcp;
};

describe("readyToDiscover with an authorization-code connection", () => {
  it("needs a connection", () => {
    expect(readyToDiscover(code(SAVED))).toBe(false);
    expect(readyToDiscover(code(SAVED), null)).toBe(false);
  });

  it("lists only with the saved scope and client id", () => {
    const edited = code(SAVED);
    edited.auth.scope = "write";
    expect(readyToDiscover(edited, code(SAVED))).toBe(false);
    edited.auth = { ...code(SAVED).auth, client_id: "other" };
    expect(readyToDiscover(edited, code(SAVED))).toBe(false);
  });

  it("lists only at the URL the connection was made for", () => {
    expect(readyToDiscover(code(SAVED), code(SAVED))).toBe(true);
    expect(readyToDiscover(code("https://other.example/mcp"), code(SAVED))).toBe(false);
  });
});
