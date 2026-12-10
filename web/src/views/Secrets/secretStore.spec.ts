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

import type { SecretBackend, SecretItem } from "@/services/secrets";
import {
  AWS_ROLE_ARN,
  backendCreateBody,
  backendDefaults,
  backendUpdateBody,
  makeBackendSchema,
} from "./SecretBackendDrawer.schema";
import {
  addedHosts,
  makeSecretSchema,
  secretDefaults,
  secretUpdateBody,
} from "./SecretDrawer.schema";
import {
  backendConfiguration,
  fetchFailureClass,
  hostLooksValid,
  isForbidden,
  isStoreDisabled,
  matchesSearch,
  providerRefusal,
  roleAttached,
  sourceLabel,
  storeFailure,
  trustPolicy,
  usedByCount,
} from "./secretStore";
import { backendItem, secretItem, t } from "./secretStore.fixtures";

const failure = (status: number, data: unknown) => ({ response: { status, data } });

describe("secretStore helpers", () => {
  it("reads code, message and used_by from an error body", () => {
    const used = { names: ["alert_a"], others: 2 };
    expect(
      storeFailure(failure(409, { code: "secret_in_use", message: "m", used_by: used })),
    ).toEqual({ status: 409, code: "secret_in_use", message: "m", usedBy: used });
    expect(storeFailure(failure(400, "bad host")).message).toBe("bad host");
    expect(storeFailure(new Error("net")).status).toBe(0);
  });

  it("tells store_disabled apart from a plain 403", () => {
    const disabled = failure(403, { code: "store_disabled", message: "" });
    expect(isStoreDisabled(disabled)).toBe(true);
    expect(isForbidden(disabled)).toBe(false);
    expect(isForbidden(failure(403, ""))).toBe(true);
    expect(isForbidden(failure(500, ""))).toBe(false);
  });

  it("labels the source by backend, or generically when backends are unreadable", () => {
    const pointer = secretItem({ source: "pointer", backend_id: "b1" });
    expect(sourceLabel(t, secretItem(), null)).toBe("Local");
    expect(sourceLabel(t, pointer, [backendItem()])).toBe("AWS · prod_aws");
    expect(sourceLabel(t, pointer, null)).toBe(t("secrets.sourceCloud"));
  });

  it("counts named and other users", () => {
    expect(usedByCount(secretItem({ used_by: { names: ["a", "b"], others: 3 } }))).toBe(5);
  });

  it("matches a search in any shown field, ignoring case and padding", () => {
    expect(matchesSearch("", ["a"])).toBe(true);
    expect(matchesSearch("  SLACK ", ["x", "hooks.slack.com"])).toBe(true);
    expect(matchesSearch("pager", ["slack_token", ""])).toBe(false);
  });

  it("describes each provider's configuration", () => {
    expect(backendConfiguration(t, backendItem())).toBe("us-east-1");
    expect(backendConfiguration(t, backendItem({ provider: "gcp", config: {} }))).toBe("—");
    const azure = backendItem({ provider: "azure", config: { cloud: "usgov", tenant_id: "T1" } });
    expect(backendConfiguration(t, azure)).toContain("T1");
  });

  it("accepts host patterns and saved pins, and rejects other URLs", () => {
    expect(hostLooksValid("*.example.com")).toBe(true);
    expect(hostLooksValid("api.example.com:8443")).toBe(true);
    for (const saved of ["https://hooks.slack.com:443", "https://x.com:8443/", "HTTPS://x.com"])
      expect(hostLooksValid(saved)).toBe(true);
    for (const bad of [
      "https://x.com:443/path",
      "http://x.com:443",
      "x.com/path",
      "x.com/",
      "a b",
      "u@x.com",
      "",
    ])
      expect(hostLooksValid(bad)).toBe(false);
  });

  it("maps fetch failure classes to copy without provider bodies", () => {
    expect(fetchFailureClass("fetch_failed:denied")).toBe("denied");
    expect(fetchFailureClass("secret_in_use")).toBeNull();
    const denied = providerRefusal(t, "aws", "denied");
    expect(denied.lead).toBeTruthy();
    expect(denied.detail).toBeTruthy();
    expect(providerRefusal(t, "gcp", "weird").detail).toBeUndefined();
  });
});

describe("secret form", () => {
  const parse = (v: object, secret?: SecretItem, state = "new", manage = true) =>
    makeSecretSchema(t, {
      secret,
      valueState: () => state as never,
      backendManage: manage,
    }).safeParse({ ...secretDefaults(secret), ...v });

  const messages = (r: ReturnType<typeof parse>) =>
    r.success ? {} : Object.fromEntries(r.error.issues.map((i) => [i.path[0], i.message]));

  it("validates name, value and hosts on create", () => {
    const r = parse({ name: "1bad", value: "abc", allowed_hosts: [] });
    expect(Object.keys(messages(r)).sort()).toEqual(["allowed_hosts", "name", "value"]);
    expect(
      parse({ name: "ok_name", value: "abcd", allowed_hosts: ["x.example.com"] }).success,
    ).toBe(true);
  });

  it("asks for the value again when a host is added to a kept local secret", () => {
    const s = secretItem();
    const r = parse({ allowed_hosts: [...s.allowed_hosts, "new.example.com"] }, s, "replacing");
    expect(messages(r).value).toBe(t("secrets.errors.valueRequired"));
    expect(addedHosts(["A.com"], ["a.com", "b.com"])).toEqual(["b.com"]);
    expect(addedHosts(["https://a.com:443"], ["a.com", "https://A.com/", "a.com:8443"])).toEqual([
      "a.com:8443",
    ]);
  });

  it("treats a host the old list already covers as not added, as the server does", () => {
    const before = ["*.example.com", "api.test.io:8443", "dot.com."];
    expect(
      addedHosts(before, ["x.example.com", "*.eu.example.com", "api.test.io:8443", "dot.com"]),
    ).toEqual([]);
    expect(
      addedHosts(before, ["example.com", "x.example.com:8443", "api.test.io", "*.test.io"]),
    ).toEqual(["example.com", "x.example.com:8443", "api.test.io", "*.test.io"]);
    expect(addedHosts(["a.com"], ["*.a.com", "http://b.com"])).toEqual(["*.a.com"]);
  });

  it("refuses an empty value once Replace is chosen", () => {
    const s = secretItem();
    expect(messages(parse({ value: "" }, s, "replacing")).value).toBe(t("common.required"));
    expect(parse({}, s, "unchanged").success).toBe(true);
  });

  it("does not check pointer fields the caller may not change", () => {
    const s = secretItem({ source: "pointer", backend_id: "b1", locator: "", allowed_hosts: [] });
    expect(parse({}, s, "unchanged", false).success).toBe(true);
    expect(parse({}, s, "unchanged", true).success).toBe(false);
  });

  it("sends only the keys that changed", () => {
    const s = secretItem();
    expect(secretUpdateBody(s, secretDefaults(s), true)).toEqual({});
    expect(
      secretUpdateBody(s, { ...secretDefaults(s), description: "New", value: "abcd" }, true),
    ).toEqual({ description: "New", value: "abcd" });
    const p = secretItem({ source: "pointer", backend_id: "b1", locator: "arn:x" });
    const edited = { ...secretDefaults(p), version: "v2", allowed_hosts: ["h.com"] };
    expect(secretUpdateBody(p, edited, true)).toEqual({ version: "v2", allowed_hosts: ["h.com"] });
    expect(secretUpdateBody(p, edited, false)).toEqual({});
  });

  it("keeps a padded json_key as stored when only the description changes", () => {
    const p = secretItem({
      source: "pointer",
      backend_id: "b1",
      locator: "arn:x",
      json_key: " k ",
    });
    expect(secretUpdateBody(p, { ...secretDefaults(p), description: "New" }, true)).toEqual({
      description: "New",
    });
  });
});

describe("backend form", () => {
  it("builds the create body with exactly the provider's keys", () => {
    const v = { ...backendDefaults(), name: " gcp_main ", provider: "gcp" as const };
    v.service_account_key = "{}";
    v.region = "ignored";
    expect(backendCreateBody(v)).toEqual({
      name: "gcp_main",
      provider: "gcp",
      auth_mode: "static",
      config: {},
      credential: { service_account_key: "{}" },
    });
  });

  it("sends the whole credential only when it is replaced", () => {
    const b = backendItem();
    const v = { ...backendDefaults(b), access_key_id: "AK", secret_access_key: "SK" };
    expect(backendUpdateBody(b, backendDefaults(b), "unchanged")).toEqual({});
    expect(backendUpdateBody(b, v, "replacing")).toEqual({
      credential: { access_key_id: "AK", secret_access_key: "SK" },
    });
    expect(backendUpdateBody(b, { ...v, region: "eu-west-1" }, "unchanged")).toEqual({
      config: { region: "eu-west-1" },
    });
  });

  it("trims pasted AWS keys and refuses keys that are only whitespace", () => {
    const v = { ...backendDefaults(), name: "aws", region: "us-east-1" };
    v.access_key_id = " AKIA1\n";
    v.secret_access_key = "\tSECRET1 ";
    expect(backendCreateBody(v).credential).toEqual({
      access_key_id: "AKIA1",
      secret_access_key: "SECRET1",
    });
    const schema = makeBackendSchema(t, { credentialState: () => "new" as never });
    expect(schema.safeParse({ ...v, access_key_id: "  " }).success).toBe(false);
  });

  it("requires config and, unless kept, every credential key", () => {
    const schema = (state: string, b?: SecretBackend) =>
      makeBackendSchema(t, { backend: b, credentialState: () => state as never });
    const created = schema("new").safeParse({ ...backendDefaults(), name: "n", region: "US EAST" });
    expect(created.success).toBe(false);
    const b = backendItem();
    expect(schema("unchanged", b).safeParse(backendDefaults(b)).success).toBe(true);
    expect(schema("replacing", b).safeParse(backendDefaults(b)).success).toBe(false);
  });
});

describe("mapped AWS backend", () => {
  const ROLE = "arn:aws:iam::123456789012:role/path/o2-reader";
  const mapped = (config: Record<string, string> = {}) =>
    backendItem({
      auth_mode: "mapped",
      config,
      has_credential: false,
      external_id: "Ab12Cd34Ef56Gh78Ij90Kl12Mn34Op56",
      principal_arn: "arn:aws:iam::210987654321:role/openobserve-node",
    });

  it("creates with no config and no credential, whatever the form held", () => {
    const v = { ...backendDefaults(), name: " roles ", auth_mode: "mapped" as const };
    v.region = "us-east-1";
    v.access_key_id = "AK";
    expect(backendCreateBody(v)).toEqual({
      name: "roles",
      provider: "aws",
      auth_mode: "mapped",
      config: {},
      credential: {},
    });
  });

  it("sends region and role only when they changed, never a credential", () => {
    const b = mapped();
    expect(backendUpdateBody(b, backendDefaults(b), "unchanged")).toEqual({});
    const attached = { ...backendDefaults(b), region: "eu-west-1", role_arn: ` ${ROLE} ` };
    expect(backendUpdateBody(b, attached, "unchanged")).toEqual({
      config: { region: "eu-west-1", role_arn: ROLE },
    });
    const kept = mapped({ region: "eu-west-1", role_arn: ROLE });
    expect(backendUpdateBody(kept, backendDefaults(kept), "unchanged")).toEqual({});
  });

  it("checks the role ARN and asks for a region with it, but needs no credential", () => {
    const b = mapped();
    const schema = makeBackendSchema(t, { backend: b, credentialState: () => "unchanged" });
    const check = (over: Record<string, string>) =>
      schema.safeParse({ ...backendDefaults(b), ...over }).success;
    expect(check({})).toBe(true);
    expect(check({ region: "us-east-1", role_arn: ROLE })).toBe(true);
    expect(check({ role_arn: ROLE })).toBe(false);
    expect(check({ region: "us-east-1", role_arn: "arn:aws:iam::123:role/x" })).toBe(false);
    expect(check({ region: "us-east-1", role_arn: "arn:aws:iam::123456789012:user/x" })).toBe(
      false,
    );
    const created = makeBackendSchema(t, { credentialState: () => "new" });
    expect(
      created.safeParse({ ...backendDefaults(), name: "n", auth_mode: "mapped" }).success,
    ).toBe(true);
    const leftover = { ...backendDefaults(), name: "n", auth_mode: "mapped", region: "US EAST" };
    expect(created.safeParse(leftover).success).toBe(true);
  });

  it("allows any printable path before the role name, but not in the name", () => {
    const arn = (role: string) => `arn:aws:iam::123456789012:role/${role}`;
    for (const role of ["o2-reader", "a!b/c#d/o2_reader+=,.@-", "p/q/r"])
      expect(AWS_ROLE_ARN.test(arn(role)), role).toBe(true);
    for (const role of ["", "/p/r", "p/", "a b/r", "p/r!", "p/r r", "p/\u00e9/r"])
      expect(AWS_ROLE_ARN.test(arn(role)), role).toBe(false);
  });

  it("builds the trust policy from the principal and the external ID", () => {
    const policy = JSON.parse(trustPolicy(mapped()));
    const statement = policy.Statement[0];
    expect(statement.Principal.AWS).toBe("arn:aws:iam::210987654321:role/openobserve-node");
    expect(statement.Action).toBe("sts:AssumeRole");
    expect(statement.Condition.StringEquals["sts:ExternalId"]).toBe(
      "Ab12Cd34Ef56Gh78Ij90Kl12Mn34Op56",
    );
    const unknown = JSON.parse(trustPolicy({ ...mapped(), principal_arn: "" }));
    expect(unknown.Statement[0].Principal.AWS).toBe("<openobserve-aws-principal-arn>");
  });

  it("tells an attached role apart and words its refusals", () => {
    expect(roleAttached(mapped())).toBe(false);
    expect(roleAttached(mapped({ region: "us-east-1" }))).toBe(false);
    expect(roleAttached(mapped({ region: "us-east-1", role_arn: ROLE }))).toBe(true);
    expect(roleAttached(backendItem())).toBe(true);
    expect(backendConfiguration(t, mapped())).toBe(t("secrets.backends.roleNotAttached"));
    expect(backendConfiguration(t, mapped({ region: "us-east-1", role_arn: ROLE }))).toContain(
      ROLE,
    );
    const policy = providerRefusal(t, "aws", "trust_policy_missing_external_id", "mapped");
    expect(policy.lead).toBe(t("secrets.backends.fetch.trustPolicyMissingExternalId"));
    expect(policy.detail).toContain("sts:ExternalId");
    expect(providerRefusal(t, "aws", "denied", "mapped").detail).toContain(
      t("secrets.backends.credentialNoun.awsRole"),
    );
  });
});
