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
import { defaultProtocolConfig } from "@/utils/synthetics/buildPayload";
import type { ProtocolCheckType } from "@/types/synthetics";
import { makeProtocolCheckSaveSchema } from "./CreateProtocolCheck.schema";

const t = (key: string) => key;

/** A check the server accepts; the per-type config is the form's own default plus its required fields. */
function validCheck(type: ProtocolCheckType): any {
  const config: any = defaultProtocolConfig(type);
  if (type === "tcp") config.tcp.port = 443;
  if (type === "ssh") config.ssh.username = "probe";
  return {
    name: "check",
    url: type === "http" ? "https://app.test" : "app.test",
    locations: ["us-east"],
    schedule: { type: "interval", intervalValue: 5, intervalUnit: "minutes" },
    ...config,
  };
}

function errors(type: ProtocolCheckType, patch: Record<string, unknown> = {}) {
  const result = makeProtocolCheckSaveSchema(t, type).safeParse({ ...validCheck(type), ...patch });
  const found: Record<string, string> = {};
  for (const issue of result.error?.issues ?? []) found[issue.path.join(".")] ??= issue.message;
  return found;
}

const TYPES: ProtocolCheckType[] = ["http", "tcp", "tls", "ssh"];
const HOST_TYPES: ProtocolCheckType[] = ["tcp", "tls", "ssh"];

describe("makeProtocolCheckSaveSchema", () => {
  it.each(TYPES)("accepts a filled %s check", (type) => {
    expect(errors(type)).toEqual({});
  });

  it.each(TYPES)("reports every blank common field of a %s check at once", (type) => {
    expect(errors(type, { name: "  ", url: "", locations: [] })).toEqual({
      name: "synthetics.validation.nameRequired",
      url:
        type === "http"
          ? "synthetics.validation.targetUrlRequired"
          : "synthetics.validation.hostRequired",
      locations: "synthetics.validation.locationsRequired",
    });
  });

  it("counts the name limit in bytes, as the server does", () => {
    expect(errors("http", { name: "a".repeat(256) })).toEqual({});
    expect(errors("http", { name: "é".repeat(128) })).toEqual({});
    expect(errors("http", { name: "é".repeat(129) })).toEqual({
      name: "synthetics.validation.nameTooLong",
    });
  });

  it.each([
    "https://app.test:8443/health",
    "{{BASE_URL}}/health",
    "https://{{HOST}}/x",
    "{{HOST}}",
    "https://x.com/{{TOKEN}}",
  ])("accepts the HTTP target %s", (url) => {
    expect(errors("http", { url })).toEqual({});
  });

  it.each([
    "app.test",
    "ftp://app.test",
    "https://",
    "{{HOST",
    "https://x.com/{{ TOKEN }}",
    "https://x.com/{{TOKEN",
  ])("rejects the HTTP target %s", (url) => {
    expect(errors("http", { url })).toEqual({ url: "synthetics.validation.urlInvalid" });
  });

  it.each(HOST_TYPES)("accepts host, host:port and templated %s targets", (type) => {
    for (const url of ["app.test", "app.test:8443", "10.0.0.1", "[::1]:22", "{{HOST}}:8443"]) {
      expect(errors(type, { url }), url).toEqual({});
    }
  });

  it.each(HOST_TYPES)("rejects a URL or whitespace in a %s target", (type) => {
    for (const url of ["https://app.test", "app .test", "app.test ", "{{ HOST }}"]) {
      expect(errors(type, { url }), url).toEqual({ url: "synthetics.validation.hostInvalid" });
    }
  });

  it.each(TYPES)("requires a whole %s timeout of at least 1000 ms and sets no maximum", (type) => {
    const withTimeout = (timeout_ms: number) =>
      errors(type, { [type]: { ...validCheck(type)[type], timeout_ms } });
    const rejected = { [`${type}.timeout_ms`]: "synthetics.validation.wholeNumberMin" };
    expect(withTimeout(1000)).toEqual({});
    expect(withTimeout(10_000_000)).toEqual({});
    expect(withTimeout(999)).toEqual(rejected);
    expect(withTimeout(1500.5)).toEqual(rejected);
  });

  it.each(HOST_TYPES)("limits the %s port to 1-65535", (type) => {
    const withPort = (port: number | null) =>
      errors(type, { [type]: { ...validCheck(type)[type], port } });
    for (const port of [1, 65535]) expect(withPort(port), String(port)).toEqual({});
    for (const port of [0, -1, 65536, 22.5, null]) {
      expect(withPort(port), String(port)).toEqual({
        [`${type}.port`]: "synthetics.validation.portInvalid",
      });
    }
  });

  it.each(TYPES)("checks a %s cron only while the schedule is a cron", (type) => {
    expect(errors(type, { schedule: { type: "cron" } })).toEqual({
      "schedule.cron": "reports.validation.invalidCron",
    });
    expect(errors(type, { schedule: { type: "cron", cron: "*/5 * * * *" } })).toEqual({
      "schedule.cron": "reports.validation.cronSixFields",
    });
    // The server judges everything else, so a cron it accepts is never refused here.
    for (const cron of ["@daily", " 0  0\t9 * * MONDAY ", "0 0 0 1 1 * 2030", "0 99 * * * *"]) {
      expect(errors(type, { schedule: { type: "cron", cron } }), cron).toEqual({});
    }
    expect(errors(type, { schedule: { type: "interval", cron: "" } })).toEqual({});
  });

  it.each(TYPES)("requires a whole %s interval of at least 1 while it is in use", (type) => {
    const withInterval = (intervalValue: number, schedule = "interval") =>
      errors(type, { schedule: { type: schedule, intervalValue, cron: "@daily" } });
    expect(withInterval(1)).toEqual({});
    for (const value of [0, -1, 1.5])
      expect(withInterval(value), String(value)).toEqual({
        schedule: "synthetics.validation.wholeNumberMin",
      });
    expect(withInterval(0, "cron")).toEqual({});
  });

  it("requires a username once HTTP basic auth is on, and never a password", () => {
    expect(errors("http", { auth: { type: "basic", username: " ", password: "x" } })).toEqual({
      "auth.username": "synthetics.validation.usernameRequired",
    });
    expect(errors("http", { auth: { type: "basic", username: "bot", password: "" } })).toEqual({});
    // Only an HTTP payload carries auth.
    expect(errors("tcp", { auth: { type: "basic", username: "", password: "" } })).toEqual({});
  });

  it("requires an SSH username but allows an empty password or key", () => {
    const ssh = validCheck("ssh").ssh;
    expect(errors("ssh", { ssh: { ...ssh, username: " " } })).toEqual({
      "ssh.username": "synthetics.validation.usernameRequired",
    });
    for (const authType of ["password", "private_key"]) {
      expect(errors("ssh", { ssh: { ...ssh, authType, secret: "" } })).toEqual({});
    }
  });
});
