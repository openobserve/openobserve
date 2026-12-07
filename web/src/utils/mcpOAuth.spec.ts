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
import i18n from "@/locales";
import type { TranslateFn } from "@/types/i18n";
import type { McpGrantRow } from "@/types/mcpOAuth";
import { adminRows, failureText, groupRowsByApp, mcpOAuthFailure } from "./mcpOAuth";

const copy = (code: string | null, reason: string | null, status?: number, minutes?: unknown) => {
  const failure = mcpOAuthFailure(code, reason, status, minutes);
  return { text: failureText(i18n.global.t as TranslateFn, failure), retry: failure.retry };
};

const ACCOUNT_NOT_ALLOWED = "This account can't connect apps. Sign in with your own account.";

const accessChanged = (count: number) =>
  `Your access to this organization changed recently. Try again in ${count} minute${count === 1 ? "" : "s"}.`;

const grant = (over: Partial<McpGrantRow>): McpGrantRow => ({
  id: "g1",
  user_id: "u1",
  email: "ana@acme.example",
  name: "Ana",
  client_name: "Code Agent",
  client_domain: "",
  label: "unverified_local",
  app_class: "local",
  access: "read",
  consented_at: 1,
  last_used_at: 0,
  ...over,
});

describe("mcpOAuthFailure", () => {
  it.each([
    ["client", null, undefined, "This app isn't registered.", false],
    ["redirect", null, undefined, "This app's return address isn't allowed.", false],
    ["request", null, undefined, "This request isn't valid. Start again from your app.", false],
    ["invalid_scope", null, 400, "This request isn't valid. Start again from your app.", false],
    ["expired", null, undefined, "This request expired. Start again from your app.", false],
    [
      "session",
      null,
      undefined,
      "Your sign-in changed after this page opened. Sign in again, then start again from your app.",
      false,
    ],
    [
      "not_allowed",
      "local",
      undefined,
      "Your organization has turned off apps on people's computers.",
      false,
    ],
    ["not_allowed", "web", undefined, "Your organization has turned off web apps.", false],
    ["not_allowed", "blocked", undefined, "This app is blocked on this server.", false],
    [
      "not_allowed",
      "no_mcp_access",
      undefined,
      "You don't have MCP access in this organization. Ask an admin to give you access.",
      false,
    ],
    ["not_allowed", "not_member", undefined, "You can't connect apps to this organization.", false],
    ["not_allowed", null, undefined, "You can't connect apps to this organization.", false],
    ["account_not_allowed", null, 403, ACCOUNT_NOT_ALLOWED, false],
    ["not_allowed", "account_not_allowed", undefined, ACCOUNT_NOT_ALLOWED, false],
    ["app_not_allowed", "web", 403, "Your organization has turned off web apps.", false],
    [
      "no_mcp_access",
      null,
      403,
      "You don't have MCP access in this organization. Ask an admin to give you access.",
      false,
    ],
    ["mcp_disabled", null, 403, "You can't connect apps to this organization.", false],
    ["https_required", null, undefined, "Connecting apps needs a secure (https) address.", false],
    [
      "from_a_newer_server",
      null,
      undefined,
      "Something went wrong with this request. Start again from your app.",
      false,
    ],
    [null, null, 429, "Too many requests. Wait a minute and try again.", true],
    [
      "temporarily_unavailable",
      null,
      503,
      "Connecting apps isn't available right now. Try again in a moment.",
      true,
    ],
    [
      "metadata_document",
      null,
      422,
      "This app's registration details couldn't be read. Start again from your app.",
      false,
    ],
  ])("error_copy_by_code: %s / %s / %s", (code, reason, status, text, retry) => {
    expect(copy(code, reason, status)).toEqual({ text, retry });
  });

  // The error page reads `minutes` from its query and the consent page from the 403 body.
  it.each([
    ["not_allowed", "access_changed", undefined, "1", 1],
    ["access_changed", null, 403, 7, 7],
    ["not_allowed", "access_changed", undefined, undefined, 1],
    ["access_changed", null, 403, "2.5", 1],
  ])("access_changed_waits: %s / %s / %s minutes=%s", (code, reason, status, minutes, count) => {
    expect(copy(code, reason, status, minutes)).toEqual({
      text: accessChanged(count),
      retry: false,
    });
  });
});

describe("groupRowsByApp", () => {
  it("group_rows_by_app: domain apps group by domain, open-registration apps by name", () => {
    const rows = [
      grant({ id: "a", label: "domain_verified", client_domain: "agents.example.com" }),
      grant({ id: "b", client_name: "Code Agent" }),
      grant({
        id: "c",
        label: "domain_verified",
        client_domain: "agents.example.com",
        client_name: "Renamed",
      }),
      grant({ id: "d", client_name: "Code Agent", user_id: "u2" }),
      grant({ id: "e", client_name: "Editor" }),
    ];
    const groups = groupRowsByApp(rows);
    expect(
      groups.map((g) => [g.key, g.verified, g.name, g.rows.map((r) => r.id).join("")]),
    ).toEqual([
      ["domain:agents.example.com", true, "Code Agent", "ac"],
      ["name:Code Agent", false, "Code Agent", "bd"],
      ["name:Editor", false, "Editor", "e"],
    ]);

    const many = groupRowsByApp(
      Array.from({ length: 11 }, (_, i) => grant({ id: `m${i}`, client_name: "Busy" })),
    );
    const collapsed = adminRows(many, new Set());
    expect(collapsed.map((r) => r.kind)).toEqual([...Array(5).fill("grant"), "more"]);
    expect(collapsed.at(-1)).toMatchObject({ kind: "more", hidden: 6 });
    const used = groupRowsByApp(
      Array.from({ length: 11 }, (_, i) => grant({ id: `m${i}`, last_used_at: i })),
    );
    const sorted = adminRows(used, new Set(), "last_used_at", "desc");
    expect(sorted.map((r) => (r.kind === "grant" ? r.grant.id : r.kind))).toEqual([
      ...["m10", "m9", "m8", "m7", "m6"],
      "more",
    ]);
    expect(adminRows(many, new Set(["name:Busy"]))).toHaveLength(11);
    const ten = groupRowsByApp(Array.from({ length: 10 }, (_, i) => grant({ id: `t${i}` })));
    expect(adminRows(ten, new Set())).toHaveLength(10);
  });
});
