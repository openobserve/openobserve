// Copyright 2026 OpenObserve Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { describe, it, expect } from "vitest";
import {
  servicenowTemplate,
  servicenowConfig,
  servicenowDestinationType,
  servicenowMergeSignIn,
  servicenowSavedCredentials,
  servicenowSignIn,
  servicenowSignInIssues,
} from "@/utils/prebuilt-templates/servicenow";

describe("servicenow template", () => {
  describe("servicenowTemplate", () => {
    it("has correct name", () => {
      expect(servicenowTemplate.name).toBe("prebuilt_servicenow");
    });

    it("has type as http", () => {
      expect(servicenowTemplate.type).toBe("http");
    });

    it("is not default", () => {
      expect(servicenowTemplate.isDefault).toBe(false);
    });

    it("has valid JSON body", () => {
      expect(() => JSON.parse(servicenowTemplate.body)).not.toThrow();
    });

    it("body contains incident fields", () => {
      const body = JSON.parse(servicenowTemplate.body);
      expect(body).toHaveProperty("short_description");
      expect(body).toHaveProperty("description");
    });
  });

  describe("servicenowConfig", () => {
    it("references correct template name", () => {
      expect(servicenowConfig.templateName).toBe("prebuilt_servicenow");
    });

    it("has correct headers", () => {
      expect(servicenowConfig.headers).toHaveProperty("Content-Type");
      expect(servicenowConfig.headers["Content-Type"]).toBe("application/json");
    });

    it("uses POST method", () => {
      expect(servicenowConfig.method).toBe("post");
    });

    it("validates instanceUrl credential field", () => {
      const instanceField = servicenowConfig.credentialFields.find((f) => f.key === "instanceUrl");
      expect(instanceField?.validator).toBeDefined();

      if (instanceField?.validator) {
        // Valid URLs
        expect(instanceField.validator("https://dev.service-now.com/api/now/table/incident")).toBe(
          true,
        );
        expect(
          instanceField.validator("https://company.service-now.com/api/now/table/incident"),
        ).toBe(true);

        // Invalid URLs
        expect(instanceField.validator("https://example.com")).not.toBe(true);
        expect(
          instanceField.validator(
            "https://evil.service-now.com.attacker.com/api/now/table/incident",
          ),
        ).not.toBe(true);
        expect(instanceField.validator("https://service-now.com/wrong/path")).not.toBe(true);
      }
    });

    it("has instance URL field", () => {
      const instanceField = servicenowConfig.credentialFields.find((f) => f.key === "instanceUrl");
      expect(instanceField).toBeDefined();
      expect(instanceField?.required).toBe(true);
    });

    it("has username field", () => {
      const usernameField = servicenowConfig.credentialFields.find((f) => f.key === "username");
      expect(usernameField).toBeDefined();
      expect(usernameField?.required).toBe(true);
      expect(usernameField?.type).toBe("text");
    });

    it("has password field", () => {
      const passwordField = servicenowConfig.credentialFields.find((f) => f.key === "password");
      expect(passwordField).toBeDefined();
      expect(passwordField?.required).toBe(true);
      expect(passwordField?.type).toBe("password");
    });

    it("persists only the non-secret fields in destination metadata", () => {
      const persistentFields = servicenowConfig.credentialFields
        .filter((field) => field.persistInMetadata)
        .map((field) => field.key);

      expect(persistentFields).toEqual(["assignmentGroup", "resolutionCode"]);
    });

    it("fills the fallback body's assignment group from the persisted field", () => {
      const placeholders = servicenowTemplate.body.match(/\{[^{}]+\}/g) ?? [];
      const persisted = servicenowConfig.credentialFields
        .filter((field) => field.persistInMetadata)
        .map((field) => `{credential_${field.key}}`);

      expect(JSON.parse(servicenowTemplate.body).assignment_group).toBe(
        "{credential_assignmentGroup}",
      );
      expect(persisted).toContain("{credential_assignmentGroup}");
      expect(placeholders).not.toContain("{assignment_group}");
    });
  });

  describe("servicenowDestinationType", () => {
    it("has correct ID", () => {
      expect(servicenowDestinationType.id).toBe("servicenow");
    });

    it("has display name", () => {
      expect(servicenowDestinationType.name).toBe("ServiceNow");
    });

    it("has correct category", () => {
      expect(servicenowDestinationType.category).toBe("incident");
    });
  });
});

const BASIC_HEADER = { Authorization: `Basic ${btoa("admin:pw")}` };
const issues = (credentials: Record<string, unknown>) =>
  servicenowSignInIssues(servicenowSignIn(credentials, true), credentials).map((i) => [
    i.field,
    i.messageKey,
  ]);

describe("servicenowSignIn", () => {
  it.each([
    ["typed", { password: "pw", authMethod: "basic" }, true],
    ["basic", { password: "{{secrets.PW}}", authMethod: "basic" }, true],
    ["basic", { password: "{{ secret.PW }}", authMethod: "basic" }, true],
    ["api_key", { password: "pw", authMethod: "api_key" }, true],
    ["typed", { password: "{{secrets.PW}}", authMethod: "basic" }, false],
    ["typed", { password: "pw", authMethod: "api_key" }, false],
  ])("is %s for %j with the store %s", (expected, credentials, store) => {
    expect(servicenowSignIn(credentials, store)).toBe(expected);
  });
});

describe("servicenowSignInIssues", () => {
  const ALONE = ["password", "alerts.prebuiltDestinations.servicenowSecretAlone"];
  const PICK = ["apiKeySecret", "alerts.prebuiltDestinations.servicenowSecretRequired"];
  const basic = (password: string, username = "o2") => ({
    authMethod: "basic",
    username,
    password,
  });
  const apiKey = (apiKeySecret: string) => ({ authMethod: "api_key", apiKeySecret });
  it.each([
    ["a typed password", basic("pw", "a:b"), []],
    ["one ref", basic(" {{secrets.PW}} "), []],
    ["text mixed with a ref", basic("x{{secrets.PW}}"), [ALONE]],
    ["two refs", basic("{{secrets.A}}{{secrets.B}}"), [ALONE]],
    ["a misspelt ref", basic("{{ secrets.PW }}"), [["password", "secrets.ref.error.refTypo"]]],
    [
      "a colon in the username of a ref password",
      basic("{{secrets.PW}}", "a:b"),
      [["username", "alerts.prebuiltDestinations.servicenowUsernameColon"]],
    ],
    [
      "a ref in the username of a ref password",
      basic("{{secrets.PW}}", "{{secrets.U}}"),
      [["username", "secrets.ref.error.fieldRefused"]],
    ],
    ["one API key ref", apiKey("{{secrets.K}}"), []],
    ["no API key", apiKey(""), [PICK]],
    ["a typed API key", apiKey("abc"), [PICK]],
    ["an API key ref with text", apiKey("x{{secrets.K}}"), [PICK]],
    ["two API key refs", apiKey("{{secrets.A}}{{secrets.B}}"), [PICK]],
  ])("checks %s", (_name, credentials, expected) => {
    expect(issues(credentials)).toEqual(expected);
  });
});

describe("servicenowMergeSignIn", () => {
  const base = { headers: { "X-Region": "eu" }, metadata: { prebuilt_type: "servicenow" } };
  const other = { Authorization: "Basic old", "X-SN-ApiKey": "old" };
  it.each([
    [
      "typed: today's Basic header, other rows kept",
      { authMethod: "basic", username: "admin", password: "pw" },
      { "X-SN-ApiKey": "old", ...BASIC_HEADER },
      {},
    ],
    [
      "basic: metadata only",
      { authMethod: "basic", username: " admin ", password: " {{secrets.PW}} " },
      {},
      {
        servicenow_auth: "basic",
        servicenow_username: "admin",
        servicenow_password: "{{secrets.PW}}",
      },
    ],
    [
      "api_key: header only, nothing of the other method",
      {
        authMethod: "api_key",
        username: "admin",
        password: "{{secrets.PW}}",
        apiKeySecret: "{{secrets.K}}",
      },
      { "x-sn-apikey": "{{secrets.K}}" },
      { servicenow_auth: "api_key" },
    ],
  ])("%s", (_name, credentials, headers, metadata) => {
    const request = { ...base, headers: { ...base.headers, ...other } };
    expect(
      servicenowMergeSignIn(servicenowSignIn(credentials, true), credentials, request),
    ).toEqual({
      headers: { ...base.headers, ...headers },
      metadata: { ...base.metadata, ...metadata },
    });
  });

  it.each(["basic", "api_key"] as const)(
    "%s drops a sign-in header whose name has outer spaces, as the server trims it",
    (signIn) => {
      const headers = { "x-sn-apikey ": "old", " Authorization": "Basic old" };
      const merged = servicenowMergeSignIn(signIn, {}, { headers, metadata: {} });
      expect(Object.values(merged.headers)).not.toContain("old");
      expect(Object.values(merged.headers)).not.toContain("Basic old");
    },
  );
});

describe("servicenowSavedCredentials", () => {
  it.each([
    ["an old destination opens as basic", {}, {}, { authMethod: "basic" }],
    [
      "a basic destination restores its username and secret",
      { servicenow_auth: "basic", servicenow_username: "o2", servicenow_password: "{{secrets.P}}" },
      {},
      { authMethod: "basic", username: "o2", password: "{{secrets.P}}" },
    ],
    [
      "an api_key destination restores its key, whatever the header's case or outer spaces",
      { servicenow_auth: "api_key" },
      { "X-SN-ApiKey ": "{{secrets.K}}" },
      { authMethod: "api_key", apiKeySecret: "{{secrets.K}}" },
    ],
  ])("%s", (_name, metadata, headers, expected) => {
    expect(servicenowSavedCredentials(metadata, headers)).toEqual(expected);
  });
});
