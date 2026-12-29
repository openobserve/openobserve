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
  SECRET_MASK,
  activeMcp,
  keptSecretPaths,
  makeToolsetFormSchema,
  keepRefusedForUrl,
  reenterReason,
  refusedSecretPaths,
  toolsetDataOf,
  toolsetFormDefaults,
  toolsetFormOf,
} from "./AssistantToolsetForm.schema";
import { toolsetBadges } from "@/components/ai_toolsets/toolPicker";

const t = (key: string, params?: Record<string, unknown>) =>
  params ? `${key}:${JSON.stringify(params)}` : key;

const STORED = {
  id: "ts_1",
  name: "pagerduty",
  kind: "mcp",
  description: "Pages people",
  data: { url: "https://pd.example/mcp", timeout_seconds: 20, headers: { Authorization: "***" } },
};

type Options = Parameters<typeof makeToolsetFormSchema>[1];

const NONE: Options = { isTaken: () => false, editing: false, mergeSecrets: true };

const issuesOf = (values: unknown, options: Options = NONE) => {
  const result = makeToolsetFormSchema(t, options).safeParse(values);
  return result.success ? [] : result.error.issues.map((i) => `${i.path.join(".")}=${i.message}`);
};

describe("toolset form schema and payload", () => {
  it("words a zero timeout in the form's own message, not zod's", () => {
    const values = toolsetFormDefaults();
    values.name = "pager";
    values.mcp.url = "https://pd.example/mcp";
    values.mcp.timeout_seconds = 0;
    expect(issuesOf(values)).toEqual(["mcp.timeout_seconds=assistant.toolsets.form.wholeNumber"]);
  });

  it("accepts a name of 64 characters and rejects 65", () => {
    const values = toolsetFormDefaults();
    values.mcp.url = "https://pd.example/mcp";
    values.name = "a".repeat(64);
    expect(issuesOf(values)).toEqual([]);
    values.name = "a".repeat(65);
    expect(issuesOf(values)).toEqual(["name=aiToolset.nameTooLong"]);
  });

  it("never loads a stored secret into the form", () => {
    const merged = toolsetFormOf(STORED, true);
    expect(merged.mcp.headers).toEqual([
      { key: "Authorization", value: null, state: "unchanged", stored: "Authorization" },
    ]);
    const plain = toolsetFormOf(STORED, false);
    expect(plain.mcp.headers).toEqual([
      { key: "Authorization", value: "", state: "new", stored: "Authorization" },
    ]);
  });

  it("sends the mask for an unchanged secret only to a merging server", () => {
    const values = toolsetFormOf(STORED, true);
    expect(toolsetDataOf(values, true).headers).toEqual({ Authorization: SECRET_MASK });
    expect(toolsetDataOf(values, false).headers).toEqual({});
  });

  it("sends a replaced secret as typed and never forwards a typed mask", () => {
    const values = toolsetFormOf(STORED, true);
    values.mcp.headers = [
      { key: "Authorization", value: "Bearer new", state: "replacing" },
      { key: "X-Mask", value: SECRET_MASK, state: "new" },
    ];
    expect(toolsetDataOf(values, true).headers).toEqual({ Authorization: "Bearer new" });
  });

  it("asks for every secret again when the server cannot keep it", () => {
    const values = toolsetFormOf(STORED, false);
    expect(issuesOf(values, { ...NONE, mergeSecrets: false })).toEqual([
      "mcp.headers.0.value=assistant.toolsets.form.enterAgain",
    ]);
    values.mcp.headers[0].value = "Bearer typed";
    expect(issuesOf(values, { ...NONE, mergeSecrets: false })).toEqual([]);
  });

  it("flags an MCP URL that is not http(s) on the URL field, before the server sees it", () => {
    const defaults = toolsetFormDefaults();
    const withUrl = (url: string) => ({
      ...defaults,
      name: "my-tool",
      mcp: { ...defaults.mcp, url },
    });
    for (const url of ["notaurl", "ftp://host/mcp", "mcp.example.com/mcp"])
      expect(issuesOf(withUrl(url))).toEqual(["mcp.url=aiToolset.mcpUrlInvalid"]);
    for (const url of ["http://localhost:8080/mcp", "https://mcp.example.com/mcp"])
      expect(issuesOf(withUrl(url))).toEqual([]);
  });

  it("loads and saves skill content", () => {
    const values = toolsetFormOf(
      { name: "triage", kind: "skill", data: { content: "## When to use" } },
      true,
    );
    expect(values.kind).toBe("skill");
    expect(issuesOf(values)).toEqual([]);
    expect(toolsetDataOf(values, true)).toEqual({ content: "## When to use" });
  });

  it("rejects a name another toolset already reaches the agent under", () => {
    const defaults = toolsetFormDefaults();
    const values = {
      ...defaults,
      name: "my-tool",
      mcp: { ...defaults.mcp, url: "https://mcp.example.com/mcp" },
    };
    expect(issuesOf(values, { ...NONE, isTaken: (agent) => agent === "my-tool" })).toEqual([
      'name=assistant.toolsets.form.nameClash:{"agent":"my-tool"}',
    ]);
    expect(
      issuesOf(values, { ...NONE, editing: true, isTaken: (agent) => agent === "my-tool" }),
    ).toEqual([]);
    // A new name must already be the one the agent sees, as the server requires.
    expect(issuesOf({ ...values, name: "My_Tool" })).toEqual(["name=aiToolset.nameInvalid"]);
  });

  it("rejects *** typed as a secret value", () => {
    const values = toolsetFormOf(STORED, true);
    values.mcp.headers[0] = { key: "Authorization", value: SECRET_MASK, state: "replacing" };
    expect(issuesOf(values)).toEqual(["mcp.headers.0.value=assistant.toolsets.form.maskValue"]);
  });

  it("sends a kept secret under its stored key even if the key field changed", () => {
    const values = toolsetFormOf(STORED, true);
    values.mcp.headers[0].key = "Authorisation";
    expect(toolsetDataOf(values, true).headers).toEqual({ Authorization: SECRET_MASK });
  });

  it("says when a merging server would refuse to keep the stored secrets", () => {
    const loaded = toolsetFormOf(
      { ...STORED, data: { ...STORED.data, headers: { Authorization: "***", "X-Team": "***" } } },
      true,
    );
    const values = structuredClone(loaded);
    expect(reenterReason(values, loaded, true)).toBeNull();
    values.mcp.url = "https://other.example/mcp";
    expect(reenterReason(values, loaded, true)).toBe("destination");
    expect(reenterReason(values, loaded, false)).toBeNull();
    const replaced = structuredClone(loaded);
    replaced.mcp.headers[1] = { key: "X-Team", value: "t7", state: "replacing", stored: "X-Team" };
    expect(reenterReason(replaced, loaded, true)).toBe("secret");
    expect(keptSecretPaths(replaced)).toEqual(["mcp.headers[0]"]);
    const removed = structuredClone(loaded);
    removed.mcp.headers.pop();
    expect(reenterReason(removed, loaded, true)).toBeNull();
  });

  describe("OAuth, presets and tool lists", () => {
    it("saves a new MCP never connected with no tools allowed, as its picker says", () => {
      const values = toolsetFormDefaults();
      values.name = "mock";
      values.mcp.url = "https://mock.example/mcp";
      const data = toolsetDataOf(values, true);
      // An absent list would allow every tool; an empty one allows none.
      expect(data.allowed_tools).toEqual([]);
      expect(toolsetBadges(data)).toEqual(["noTools", "notVerified"]);
    });

    const OAUTH = {
      ...STORED,
      region_only: true,
      data: {
        url: "https://dt.example/mcp",
        timeout_seconds: 30,
        headers: { "X-Tenant": "***" },
        auth: {
          type: "oauth_client_credentials",
          token_url: "https://sso.example/token",
          client_id: "id-1",
          client_secret: "***",
          scope: "a b",
          extra_params: { resource: "***" },
        },
        allowed_tools: ["search_*"],
        write_tools: [],
        tool_classes: [{ tool: "search_logs", class: "logs" }],
        preset: { id: "dynatrace", revision: 2, params: { env: "https://dt.example" } },
        tools_verified_at: 5,
      },
    };

    it("keeps the stored client secret, lists and keys it doesn't edit, without URL copies", () => {
      const values = toolsetFormOf(OAUTH, true);
      expect(values.region_only).toBe(true);
      expect(values.mcp.auth.secret).toEqual({
        key: "client_secret",
        value: null,
        state: "unchanged",
        stored: "client_secret",
      });
      expect(toolsetDataOf(values, true)).toEqual({
        schema: 2,
        url: "https://dt.example/mcp",
        headers: { "X-Tenant": SECRET_MASK },
        timeout_seconds: 30,
        auth: {
          type: "oauth_client_credentials",
          token_url: "https://sso.example/token",
          client_id: "id-1",
          client_secret: SECRET_MASK,
          scope: "a b",
          extra_params: { resource: "***" },
        },
        allowed_tools: ["search_*"],
        write_tools: [],
        tool_classes: [{ tool: "search_logs", class: "logs" }],
        preset: { id: "dynatrace", revision: 2 },
      });
    });

    it("asks for the client secret again when the token URL moves", () => {
      const loaded = toolsetFormOf(OAUTH, true);
      const values = structuredClone(loaded);
      values.mcp.auth.token_url = "https://other.example/token";
      expect(reenterReason(values, loaded, true)).toBe("destination");
      expect(keptSecretPaths(values)).toEqual([
        "mcp.headers[0]",
        "mcp.auth.secret",
        "mcp.auth.params[0]",
      ]);
    });

    it("asks for the auth secrets again when the client ID changes, as for a new token URL", () => {
      const loaded = toolsetFormOf(OAUTH, true);
      const values = structuredClone(loaded);
      values.mcp.auth.client_id = " id-1 ";
      expect(reenterReason(values, loaded, true)).toBeNull();
      values.mcp.auth.client_id = "id-2";
      expect(reenterReason(values, loaded, true)).toBe("destination");
      expect(refusedSecretPaths(values, loaded, true)).toEqual([
        "mcp.auth.secret",
        "mcp.auth.params[0]",
      ]);
      expect(keepRefusedForUrl(values, loaded, true, false)).toEqual({
        headers: false,
        auth: true,
        writeHeaders: false,
      });
      // Every auth secret typed again is a new app's own, so the save goes ahead.
      values.mcp.auth.secret = { key: "client_secret", value: "s2", state: "replacing" };
      values.mcp.auth.params[0] = { ...values.mcp.auth.params[0], value: "r2", state: "replacing" };
      expect(reenterReason(values, loaded, true)).toBeNull();
    });

    it("loads extra params as kept rows and sends new, kept, replaced and removed ones", () => {
      const values = toolsetFormOf(OAUTH, true);
      expect(values.mcp.auth.params).toEqual([
        { key: "resource", value: null, state: "unchanged", stored: "resource" },
      ]);
      expect(values.mcp.auth.extra).toEqual({});
      values.mcp.auth.params.push({ key: " audience ", value: "aud", state: "new" });
      expect(toolsetDataOf(values, true).auth).toMatchObject({
        extra_params: { resource: SECRET_MASK, audience: "aud" },
      });
      values.mcp.auth.params[0] = { ...values.mcp.auth.params[0], value: "u2", state: "replacing" };
      expect(toolsetDataOf(values, true).auth).toMatchObject({
        extra_params: { resource: "u2", audience: "aud" },
      });
      values.mcp.auth.params = [];
      expect(toolsetDataOf(values, true).auth).not.toHaveProperty("extra_params");
      // An older server can't keep a masked value, so each must be typed again.
      const plain = toolsetFormOf(OAUTH, false);
      expect(plain.mcp.auth.params[0]).toMatchObject({ value: "", state: "new" });
      expect(toolsetDataOf(plain, false).auth).not.toHaveProperty("extra_params");
    });

    it("refuses a reserved extra param name, a typed mask and a value without a name", () => {
      const values = toolsetFormOf(OAUTH, true);
      values.mcp.auth.secret = { key: "client_secret", value: "s", state: "replacing" };
      const editing = { ...NONE, editing: true };
      expect(issuesOf(values, editing)).toEqual([]);
      values.mcp.auth.params = [
        { key: "Grant_Type", value: "x", state: "new" },
        { key: "aud", value: SECRET_MASK, state: "new" },
        { key: "", value: "orphan", state: "new" },
      ];
      expect(issuesOf(values, editing)).toEqual([
        'mcp.auth.params.0.key=aiToolset.extraParamReserved:{"name":"Grant_Type"}',
        "mcp.auth.params.1.value=assistant.toolsets.form.maskValue",
        "mcp.auth.params.2.key=aiToolset.extraParamNameRequired",
      ]);
    });

    it("treats a kept extra param like the client secret when a URL moves", () => {
      const loaded = toolsetFormOf(OAUTH, true);
      const values = structuredClone(loaded);
      values.mcp.headers = [];
      values.mcp.auth.secret = { key: "client_secret", value: "s", state: "replacing" };
      expect(reenterReason(values, loaded, true)).toBeNull();
      values.mcp.auth.token_url = "https://other.example/token";
      expect(reenterReason(values, loaded, true)).toBe("destination");
      expect(refusedSecretPaths(values, loaded, true)).toEqual(["mcp.auth.params[0]"]);
    });

    it("refuses every auth secret on a token URL change, and the headers only on an MCP URL change", () => {
      const loaded = toolsetFormOf(OAUTH, true);
      const values = structuredClone(loaded);
      values.mcp.auth.token_url = "https://other.example/token";
      expect(refusedSecretPaths(values, loaded, true)).toEqual([
        "mcp.auth.secret",
        "mcp.auth.params[0]",
      ]);
      values.mcp.url = "https://other.example/mcp";
      expect(refusedSecretPaths(values, loaded, true)).toEqual([
        "mcp.headers[0]",
        "mcp.auth.secret",
        "mcp.auth.params[0]",
      ]);
    });

    it("refuses keeping a stored value only on the lists whose URL moved, and only while it is moved", () => {
      const loaded = toolsetFormOf(OAUTH, true);
      const values = structuredClone(loaded);
      const none = { headers: false, auth: false, writeHeaders: false };
      expect(keepRefusedForUrl(values, loaded, true, true)).toEqual(none);
      values.mcp.auth.token_url = "https://other.example/token";
      expect(keepRefusedForUrl(values, loaded, true, true)).toEqual({ ...none, auth: true });
      values.mcp.url = "https://other.example/mcp";
      expect(keepRefusedForUrl(values, loaded, true, true)).toEqual({
        headers: true,
        auth: true,
        writeHeaders: true,
      });
      expect(keepRefusedForUrl(values, loaded, false, false)).toEqual(none);
      values.mcp.url = loaded.mcp.url;
      values.mcp.auth.token_url = loaded.mcp.auth.token_url;
      expect(keepRefusedForUrl(values, loaded, true, true)).toEqual(none);
    });

    it("needs a client secret and an https token URL, and no typed Authorization header", () => {
      const values = toolsetFormDefaults();
      values.name = "dt";
      values.mcp.url = "https://dt.example/mcp";
      values.mcp.auth.client_id = "id-1";
      values.mcp.auth.token_url = "http://sso.example/token";
      values.mcp.headers = [{ key: "Authorization", value: "Bearer x", state: "new" }];
      expect(issuesOf(values)).toEqual([
        "mcp.auth.token_url=aiToolset.tokenUrlHttps",
        "mcp.auth.secret.value=aiToolset.clientSecretRequired",
        "mcp.headers.0.key=aiToolset.authorizationWithOauth",
      ]);
      const replicated = { ...NONE, missingSecretOk: () => true };
      values.mcp.auth.token_url = "https://sso.example/token";
      values.mcp.headers = [];
      expect(issuesOf(values, replicated)).toEqual([]);
    });

    it("starts a new MCP with every tool off and refuses an empty preset field", () => {
      const values = toolsetFormDefaults();
      values.name = "dd";
      values.mcp.url = "https://dd.example/mcp";
      expect(toolsetDataOf(values, true).allowed_tools).toEqual([]);
      values.mcp.preset_params = { site: " " };
      expect(issuesOf(values)).toEqual(["mcp.preset_params.site=aiToolset.presetParamRequired"]);
    });
  });

  it("loads AutoResolve's write headers by name only and keeps each unless it is replaced", () => {
    const record = {
      ...STORED,
      data: { ...STORED.data, write_header_names: ["X-Write", "X-Org"] },
    };
    // Even a server that cannot keep the plain headers keeps a write header sent as the mask.
    const values = toolsetFormOf(record, false);
    expect(values.mcp.writeHeaders).toEqual([
      { key: "X-Write", value: null, state: "unchanged", stored: "X-Write" },
      { key: "X-Org", value: null, state: "unchanged", stored: "X-Org" },
    ]);
    values.mcp.headers = [];
    values.mcp.writeHeaders[1] = {
      key: "X-Org",
      value: "o-2",
      state: "replacing",
      stored: "X-Org",
    };
    values.mcp.writeHeaders.push({ key: "X-New", value: "n-1", state: "new" });
    expect(toolsetDataOf(values, false, true).write_headers).toEqual({
      "X-Write": SECRET_MASK,
      "X-Org": "o-2",
      "X-New": "n-1",
    });
    // Without AutoResolve the body leaves them out, so the server keeps the stored ones.
    expect(toolsetDataOf(values, false, false)).not.toHaveProperty("write_headers");
  });

  it("asks for a new write header's value and refuses a typed mask", () => {
    const values = toolsetFormDefaults();
    values.name = "pager";
    values.mcp.url = "https://pd.example/mcp";
    values.mcp.writeHeaders = [
      { key: "X-Write", value: "", state: "new" },
      { key: "X-Org", value: SECRET_MASK, state: "new" },
    ];
    expect(issuesOf(values)).toEqual([
      "mcp.writeHeaders.0.value=assistant.toolsets.form.enterAgain",
      "mcp.writeHeaders.1.value=assistant.toolsets.form.maskValue",
    ]);
  });

  it("asks for kept write headers again when the URL changes, and only when they are sent", () => {
    const record = {
      ...STORED,
      data: { ...STORED.data, headers: {}, write_header_names: ["X-Write"] },
    };
    const loaded = toolsetFormOf(record, true);
    const values = structuredClone(loaded);
    values.mcp.url = "https://other.example/mcp";
    expect(reenterReason(values, loaded, true, true)).toBe("destination");
    expect(keptSecretPaths(values, true)).toEqual(["mcp.writeHeaders[0]"]);
    // Without AutoResolve the body leaves them out, and the server drops them for a new URL.
    expect(reenterReason(values, loaded, true, false)).toBeNull();
    expect(keptSecretPaths(values)).toEqual([]);
  });

  it("asks again only for the list whose kept secret would travel next to a new one", () => {
    const record = {
      ...STORED,
      data: { ...STORED.data, headers: { Authorization: "***" }, write_header_names: ["X-Write"] },
    };
    const loaded = toolsetFormOf(record, true);
    const values = structuredClone(loaded);
    values.mcp.writeHeaders.push({ key: "X-New", value: "n-1", state: "new" });
    expect(reenterReason(values, loaded, true, true)).toBe("secret");
    expect(refusedSecretPaths(values, loaded, true, true)).toEqual(["mcp.writeHeaders[0]"]);
    // A changed URL refuses every kept secret in both lists.
    values.mcp.url = "https://other.example/mcp";
    expect(refusedSecretPaths(values, loaded, true, true)).toEqual([
      "mcp.headers[0]",
      "mcp.writeHeaders[0]",
    ]);
  });

  describe("authorization code", () => {
    const CONNECTED = {
      id: "ts_2",
      name: "pagerduty",
      kind: "mcp",
      data: {
        url: "https://mcp.pagerduty.example/mcp",
        timeout_seconds: 30,
        headers: {},
        auth: {
          type: "oauth_authorization_code",
          authorize_url: "https://app.pagerduty.example/oauth/authorize",
          token_url: "https://app.pagerduty.example/oauth/token",
          client_id: "app-1",
          client_secret: "***",
          scope: "read write",
          // The server returns these as typed: they are vendor knobs, not secrets.
          extra_params: { audience: "api" },
          connected_as: "bot@example.com",
          expires_at: 1_900_000_000_000_000,
          access_token: "***",
          refresh_token: "***",
        },
      },
    };

    it("loads the stored fields with the secrets kept, never shown", () => {
      const { auth } = toolsetFormOf(CONNECTED, true).mcp;
      expect(auth).toMatchObject({
        type: "oauth_authorization_code",
        authorize_url: "https://app.pagerduty.example/oauth/authorize",
        token_url: "https://app.pagerduty.example/oauth/token",
        client_id: "app-1",
        scope: "read write",
        secret: { value: null, state: "unchanged" },
        params: [{ key: "audience", value: "api", state: "new" }],
      });
      expect(JSON.stringify(auth)).not.toMatch(/access_token|refresh_token|bot@example|expires_at/);
    });

    it("asks for the client secret again when the client ID changes", () => {
      const loaded = toolsetFormOf(CONNECTED, true);
      const values = structuredClone(loaded);
      values.mcp.auth.client_id = "app-2";
      expect(reenterReason(values, loaded, true)).toBe("destination");
      expect(refusedSecretPaths(values, loaded, true)).toEqual(["mcp.auth.secret"]);
      values.mcp.auth.secret = { key: "client_secret", value: "s2", state: "replacing" };
      expect(reenterReason(values, loaded, true)).toBeNull();
    });

    it("saves an edit without the server-owned fields, so the connection stays", () => {
      const values = toolsetFormOf(CONNECTED, true);
      values.mcp.auth.scope = "read";
      expect(toolsetDataOf(values, true).auth).toEqual({
        type: "oauth_authorization_code",
        authorize_url: "https://app.pagerduty.example/oauth/authorize",
        token_url: "https://app.pagerduty.example/oauth/token",
        client_id: "app-1",
        client_secret: SECRET_MASK,
        scope: "read",
        extra_params: { audience: "api" },
      });
      expect(toolsetDataOf(toolsetFormOf(CONNECTED, false), false).auth).toMatchObject({
        extra_params: { audience: "api" },
      });
    });

    it("round-trips unchanged and keeps an Authorization header out of the request", () => {
      const values = toolsetFormOf(CONNECTED, true);
      values.mcp.headers = [{ key: "Authorization", value: null, state: "unchanged" }];
      const data = toolsetDataOf(values, true);
      expect(data.headers).toEqual({});
      expect(toolsetFormOf({ ...CONNECTED, data }, true).mcp.auth).toEqual(
        toolsetFormOf(CONNECTED, true).mcp.auth,
      );
    });

    it("validates both URLs, the client id and a typed secret", () => {
      const values = toolsetFormOf(CONNECTED, false);
      values.name = "pagerduty";
      expect(issuesOf(values, { ...NONE, editing: true })).toEqual([
        "mcp.auth.secret.value=aiToolset.clientSecretRequired",
      ]);
      values.mcp.auth.authorize_url = "http://idp.example/authorize";
      values.mcp.auth.token_url = "";
      values.mcp.auth.client_id = " ";
      values.mcp.auth.secret.value = SECRET_MASK;
      values.mcp.auth.params = [];
      expect(issuesOf(values, { ...NONE, editing: true })).toEqual([
        "mcp.auth.authorize_url=aiToolset.oauth.authorizeUrlHttps",
        "mcp.auth.token_url=aiToolset.oauth.tokenUrlRequired",
        "mcp.auth.client_id=aiToolset.oauth.clientIdRequired",
        "mcp.auth.secret.value=assistant.toolsets.form.maskValue",
      ]);
    });

    it("lets a preset leave the URLs for the admin, who must fill them before saving", () => {
      const values = toolsetFormDefaults();
      values.name = "servicenow";
      values.mcp.url = "https://now.example/mcp";
      values.mcp.auth.type = "oauth_authorization_code";
      expect(issuesOf(values)).toContain(
        "mcp.auth.authorize_url=aiToolset.oauth.authorizeUrlRequired",
      );
    });

    describe("installation's shared app", () => {
      const SHARED = {
        ...CONNECTED,
        data: {
          ...CONNECTED.data,
          auth: {
            type: "oauth_authorization_code",
            app: "shared",
            connected_as: "bot@example.com",
            access_token: "***",
            refresh_token: "***",
          },
        },
      };

      it("loads a saved shared toolset with no client fields and no kept secret", () => {
        const { auth } = toolsetFormOf(SHARED, true).mcp;
        expect(auth).toMatchObject({
          type: "oauth_authorization_code",
          client_id: "",
          secret: { state: "new" },
          extra: { app: "shared" },
        });
        expect(JSON.stringify(auth)).not.toMatch(/access_token|refresh_token|bot@example/);
      });

      it("saves only the type and the app, whatever the form still holds of an own app", () => {
        const values = toolsetFormOf(CONNECTED, true);
        values.mcp.auth.extra = { app: "shared" };
        values.mcp.auth.params = [{ key: "audience", value: null, state: "unchanged" }];
        expect(toolsetDataOf(values, true).auth).toEqual({
          type: "oauth_authorization_code",
          app: "shared",
        });
      });

      it("round-trips unchanged through load and save", () => {
        const data = toolsetDataOf(toolsetFormOf(SHARED, true), true);
        expect(data.auth).toEqual({ type: "oauth_authorization_code", app: "shared" });
      });

      it("needs no URL, client id or secret, and asks for no kept secret again", () => {
        const values = toolsetFormOf(SHARED, true);
        values.name = "pagerduty";
        expect(issuesOf(values, { ...NONE, editing: true })).toEqual([]);
        const own = toolsetFormOf(CONNECTED, true);
        own.mcp.auth.extra = { app: "shared" };
        own.mcp.url = "https://elsewhere.example/mcp";
        expect(reenterReason(own, toolsetFormOf(CONNECTED, true), true)).toBeNull();
        expect(keptSecretPaths(own)).toEqual([]);
      });

      it("still refuses an Authorization header typed beside it", () => {
        const values = toolsetFormOf(SHARED, true);
        values.name = "pagerduty";
        values.mcp.headers = [{ key: "Authorization", value: "Bearer x", state: "new" }];
        expect(issuesOf(values, { ...NONE, editing: true })).toEqual([
          "mcp.headers.0.key=aiToolset.authorizationWithOauth",
        ]);
      });

      it("sends an own app as before when the app key is absent or own", () => {
        const values = toolsetFormOf(CONNECTED, true);
        values.mcp.auth.extra = { app: "own" };
        expect(toolsetDataOf(values, true).auth).toMatchObject({ client_id: "app-1" });
        values.mcp.auth.extra = {};
        expect(toolsetDataOf(values, true).auth).toMatchObject({ client_id: "app-1" });
      });
    });

    it("drops the connection fields from a client-credentials row", () => {
      const stored = {
        ...STORED,
        data: {
          ...STORED.data,
          auth: {
            type: "oauth_client_credentials",
            token_url: "https://t.example/",
            client_id: "c",
          },
        },
      };
      expect(toolsetFormOf(stored, true).mcp.auth).toMatchObject({
        type: "oauth_client_credentials",
        authorize_url: "",
      });
    });
  });

  describe("auth method", () => {
    const ready = () => {
      const values = toolsetFormDefaults();
      values.name = "gh";
      values.mcp.url = "https://gh.example/mcp";
      values.mcp.headers = [{ key: "Authorization", value: "Bearer t", state: "new" }];
      return values;
    };

    it("sends only the token when the method is headers, even with OAuth fields filled", () => {
      const values = ready();
      values.mcp.method = "headers";
      values.mcp.auth = {
        ...values.mcp.auth,
        client_id: "app",
        token_url: "https://t.example/token",
        secret: { key: "client_secret", value: "s", state: "new" },
      };
      const data = toolsetDataOf(values, true);
      expect(data.headers).toEqual({ Authorization: "Bearer t" });
      expect(data).not.toHaveProperty("auth");
    });

    it("sends only the OAuth app, never the Authorization header, when the method is OAuth", () => {
      const values = ready();
      values.mcp.method = "oauth_authorization_code";
      values.mcp.auth = {
        ...values.mcp.auth,
        authorize_url: "https://a.example/authorize",
        token_url: "https://a.example/token",
        client_id: "app",
        secret: { key: "client_secret", value: "s", state: "new" },
      };
      const data = toolsetDataOf(values, true);
      expect(data.headers).toEqual({});
      expect(data.auth).toMatchObject({ type: "oauth_authorization_code", client_id: "app" });
    });

    it("takes the auth type from the chosen method", () => {
      const values = ready();
      values.mcp.method = "oauth_client_credentials";
      values.mcp.auth.type = "oauth_authorization_code";
      expect(activeMcp(values.mcp).auth.type).toBe("oauth_client_credentials");
    });

    it("does not check the fields of the method not chosen", () => {
      const values = ready();
      values.mcp.method = "oauth_client_credentials";
      values.mcp.headers = [];
      values.mcp.auth.client_id = "svc";
      values.mcp.auth.token_url = "https://t.example/token";
      values.mcp.auth.secret = { key: "client_secret", value: "s", state: "new" };
      expect(issuesOf(values)).toEqual([]);
      values.mcp.method = "headers";
      values.mcp.auth.secret = { key: "client_secret", value: "", state: "new" };
      values.mcp.headers = [{ key: "Authorization", value: "Bearer t", state: "new" }];
      expect(issuesOf(values)).toEqual([]);
    });

    it("requires the client id of a chosen client-credentials method", () => {
      const values = ready();
      values.mcp.method = "oauth_client_credentials";
      values.mcp.headers = [];
      values.mcp.auth.token_url = "https://t.example/token";
      values.mcp.auth.secret = { key: "client_secret", value: "s", state: "new" };
      expect(issuesOf(values)).toEqual(["mcp.auth.client_id=aiToolset.clientIdRequired"]);
    });

    it("ignores a kept secret of the method not chosen when a URL moves", () => {
      const stored = {
        ...STORED,
        data: {
          ...STORED.data,
          headers: {},
          preset: { id: "dynatrace", revision: 1 },
          auth: {
            type: "oauth_client_credentials",
            token_url: "https://t.example/token",
            client_id: "svc",
            client_secret: "***",
          },
        },
      };
      const loaded = toolsetFormOf(stored, true);
      expect(loaded.mcp.method).toBe("oauth_client_credentials");
      const values = structuredClone(loaded);
      values.mcp.method = "headers";
      values.mcp.url = "https://other.example/mcp";
      expect(reenterReason(values, loaded, true)).toBeNull();
      expect(keptSecretPaths(values)).toEqual([]);
    });

    it("loads Custom MCP with no method, and a preset's toolset with the saved one", () => {
      expect(toolsetFormOf(STORED, true).mcp.method).toBeNull();
      const preset = {
        ...STORED,
        data: { ...STORED.data, preset: { id: "pagerduty", revision: 1 } },
      };
      expect(toolsetFormOf(preset, true).mcp.method).toBe("headers");
    });
  });
});
