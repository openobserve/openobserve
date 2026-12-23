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

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  agentNameOf,
  hasToolsetHealth,
  healthOf,
  refreshOf,
  matchesToolset,
  parseToolsetRows,
  presetOAuthClientCredentials,
  presetOAuthCode,
  sharedAppUrl,
  signInOf,
  storedAuthMethod,
} from "./assistantToolsets";
import type { Preset } from "@/components/ai_toolsets/presets";

const RAW = [
  { id: "1", name: "My_Tool", kind: "mcp", description: "Pages people", data: { url: "x" } },
  { id: "2", name: "my-tool", kind: "skill" },
  { id: "3", name: "custom", kind: "generic" },
];

describe("assistantToolsets", () => {
  it("folds names exactly as the server does", () => {
    const vectors: [string, string][] = [
      [" My_Tool ", "my-tool"],
      ["a b_c", "a-b-c"],
      ["my-_tool", "my-tool"],
      ["-tool", "tool"],
      ["Café.API", "caf-api"],
      ["___", "toolset"],
      ["", "toolset"],
      ["x".repeat(70), "x".repeat(64)],
    ];
    for (const [name, agent] of vectors) expect(agentNameOf(name)).toBe(agent);
  });

  it("drops rows with removed or unknown kinds, oversize text or no id", () => {
    const rows = parseToolsetRows([
      ...RAW,
      { id: "4", name: "x", kind: "rogue" },
      { name: "no-id", kind: "mcp" },
      { id: "5", name: "y".repeat(600), kind: "mcp" },
      { id: "6", name: "old-toolset", kind: "cli" },
      "junk",
    ]);
    expect(rows.map((row) => row.id)).toEqual(["1", "2", "3"]);
    expect(parseToolsetRows({ toolsets: [] })).toEqual([]);
  });

  it("detects the health fields only when a record carries them", () => {
    expect(hasToolsetHealth(parseToolsetRows(RAW))).toBe(false);
    const rows = parseToolsetRows([{ ...RAW[0], enabled: false, status: { state: "disabled" } }]);
    expect(hasToolsetHealth(rows)).toBe(true);
    expect(healthOf(rows[0])).toBe("disabled");
    expect(healthOf(parseToolsetRows([{ ...RAW[0], enabled: true }])[0])).toBe("never");
  });

  it("reads the server status object and never infers OK from last use", () => {
    const [failing] = parseToolsetRows([
      {
        ...RAW[0],
        enabled: true,
        last_used_at: 9,
        status: { state: "failing", since: 5, last_error: "The server did not answer." },
      },
    ]);
    expect(healthOf(failing)).toBe("failing");
    expect(failing.failingSince).toBe(5);
    expect(failing.lastError).toBe("The server did not answer.");
    const [never] = parseToolsetRows([
      { ...RAW[0], enabled: true, last_used_at: 9, status: { state: "never_used" } },
    ]);
    expect(healthOf(never)).toBe("never");
    const [unknown] = parseToolsetRows([
      { ...RAW[0], enabled: true, last_used_at: 9, status: { state: "weird" } },
    ]);
    expect(healthOf(unknown)).toBe("never");
    expect(parseToolsetRows([{ ...RAW[0], status: "ok" }])[0].health).toBeUndefined();
  });

  it("shows a sign-in's refresh state over its health, and disabled over both", () => {
    const row = (connection: unknown, enabled = true) =>
      parseToolsetRows([
        { ...RAW[0], enabled, status: { state: enabled ? "ok" : "disabled", connection } },
      ])[0];
    expect(healthOf(row("refreshing"))).toBe("refreshing");
    expect(healthOf(row("retrying"))).toBe("retrying");
    expect(healthOf(row("failed"))).toBe("failed");
    expect(row("failed").refresh).toBe("failed");
    expect(healthOf(row("reconnect_required"))).toBe("reconnect");
    expect(healthOf(row("app_changed"))).toBe("reconnect");
    expect(healthOf(row("not_connected"))).toBe("unconnected");
    for (const other of ["ok", "weird", 3, undefined]) {
      expect(healthOf(row(other))).toBe("ok");
    }
    expect(healthOf(row("failed", false))).toBe("disabled");
    expect(healthOf(row("not_connected", false))).toBe("disabled");
    expect(signInOf({ state: "never_used", connection: "not_connected" })).toBe("unconnected");
    expect(signInOf({ state: "ok", connection: "refreshing" })).toBeUndefined();
    expect(refreshOf({ state: "ok", connection: "retrying" })).toBe("retrying");
    expect(refreshOf("retrying")).toBeUndefined();
  });

  it("keeps the server's rename flag and agent name, folding the name when it sends none", () => {
    const rows = parseToolsetRows([
      RAW[0],
      { ...RAW[1], rename_needed: true, agent_name: "my-tool-type-1" },
    ]);
    expect(rows.map((row) => [row.agentName, row.renameNeeded])).toEqual([
      ["my-tool", undefined],
      ["my-tool-type-1", true],
    ]);
  });

  it("searches the displayed kind label, name and description", () => {
    const [mcp] = parseToolsetRows(RAW);
    expect(matchesToolset(mcp, "MCP server", "MCP server")).toBe(true);
    expect(matchesToolset(mcp, "pages", "MCP server")).toBe(true);
    expect(matchesToolset(mcp, "skill", "MCP server")).toBe(false);
    expect(matchesToolset(mcp, "  ", "MCP server")).toBe(true);
  });

  describe("preset auth options", () => {
    const preset = {
      id: "github",
      auth_options: [
        { type: "headers", headers: [{ name: "Authorization" }] },
        {
          type: "oauth_authorization_code",
          authorize_url: "https://a.example/authorize",
          token_url: "https://a.example/token",
          scope: "repo",
        },
        { type: "oauth_client_credentials", token_url: "https://c.example/token" },
      ],
    } as unknown as Preset;

    it("reads each method's defaults from its own entry", () => {
      expect(presetOAuthCode(preset)).toEqual({
        authorize_url: "https://a.example/authorize",
        token_url: "https://a.example/token",
        scope: "repo",
      });
      expect(presetOAuthClientCredentials(preset)).toEqual({
        token_url: "https://c.example/token",
        scope: undefined,
      });
    });

    it("has no OAuth defaults for a preset without that method", () => {
      const tokenOnly = { id: "argo", auth_options: [preset.auth_options![0]] } as Preset;
      expect(presetOAuthCode(tokenOnly)).toBeUndefined();
      expect(presetOAuthClientCredentials(tokenOnly)).toBeUndefined();
      expect(presetOAuthCode(null)).toBeUndefined();
    });

    it("reads the method a stored auth was saved with; none is a token", () => {
      expect(storedAuthMethod({ type: "oauth_authorization_code" })).toBe(
        "oauth_authorization_code",
      );
      expect(storedAuthMethod({ type: "oauth_client_credentials" })).toBe(
        "oauth_client_credentials",
      );
      expect(storedAuthMethod(undefined)).toBe("headers");
      expect(storedAuthMethod({ type: "other" })).toBe("headers");
    });
  });
});

describe("preset OAuth defaults", () => {
  const SLACK: Preset = {
    id: "slack",
    kind: "mcp",
    label: "Slack",
    revision: 1,
    url_template: "https://mcp.slack.com/mcp",
    auth_options: [
      {
        type: "oauth_authorization_code",
        authorize_url: "https://slack.com/authorize",
        token_url: "https://slack.com/token",
        scope: "read",
      },
    ],
  };

  it("reads authorization-code defaults, and none from another type or no preset", () => {
    expect(presetOAuthCode(SLACK)).toEqual({
      authorize_url: "https://slack.com/authorize",
      token_url: "https://slack.com/token",
      scope: "read",
    });
    expect(
      presetOAuthCode({ ...SLACK, auth_options: [{ type: "oauth_client_credentials" }] }),
    ).toBeUndefined();
    expect(presetOAuthCode({ ...SLACK, auth_options: undefined })).toBeUndefined();
    expect(presetOAuthCode(null)).toBeUndefined();
  });

  it("shares an app only for a preset with both URLs and a complete default MCP URL", () => {
    expect(sharedAppUrl(SLACK)).toBe("https://mcp.slack.com/mcp");
    const regional = {
      ...SLACK,
      url_template: "https://{region}/mcp",
      params: [{ name: "region", label: "Region", default: "mcp.example.com" }],
    };
    expect(sharedAppUrl(regional)).toBe("https://mcp.example.com/mcp");
    expect(sharedAppUrl({ ...regional, params: [{ name: "region", label: "Region" }] })).toBeNull();
    expect(
      sharedAppUrl({
        ...SLACK,
        auth_options: [{ type: "oauth_authorization_code", scope: "mcp_server" }],
      }),
    ).toBeNull();
    expect(sharedAppUrl({ ...SLACK, url_template: undefined })).toBeNull();
    // A preset that also offers a token connects without an administrator, so it never shares.
    expect(
      sharedAppUrl({
        ...SLACK,
        auth_options: [
          { type: "headers", headers: [{ name: "Authorization" }] },
          ...SLACK.auth_options,
        ],
      }),
    ).toBeNull();
  });
});

describe("shipped presets", () => {
  it("share an app for exactly PagerDuty and Slack, the OAuth-only presets", () => {
    const file = resolve(__dirname, "../../../../../config/prebuilt-ai-toolsets.json");
    const { presets } = JSON.parse(readFileSync(file, "utf8")) as { presets: Preset[] };
    const shareable = presets.filter((p) => sharedAppUrl(p) !== null).map((p) => p.id);
    expect(shareable.sort()).toEqual(["pagerduty", "slack"]);
  });
});
