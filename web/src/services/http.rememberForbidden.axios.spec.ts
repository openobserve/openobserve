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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The global test setup replaces the module; this spec needs the real interceptors on real axios.
vi.unmock("@/services/http.ts");

vi.mock("../stores", () => ({
  default: {
    state: { API_ENDPOINT: "http://localhost:5080", zoConfig: { sso_enabled: false } },
    dispatch: vi.fn(),
  },
}));
vi.mock("../aws-exports", () => ({ default: { isCloud: "false", isEnterprise: "true" } }));
vi.mock("@/utils/zincutils", () => ({
  getPath: () => "/web/",
  useLocalCurrentUser: vi.fn(),
  useLocalUserInfo: vi.fn(),
}));

const { recordForbidden } = vi.hoisted(() => ({ recordForbidden: vi.fn() }));
vi.mock("@/composables/useAccessStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/useAccessStore")>()),
  recordForbidden,
  noteAccessSuccess: vi.fn(),
  currentAccessRouteKey: vi.fn(() => "route-a"),
}));
vi.mock("@/composables/useLicenseDenials", () => ({ addLicenseDeniedError: vi.fn() }));

import axios, { AxiosError, type InternalAxiosRequestConfig } from "axios";
import http from "./http";
import { accessPermission, extractResourceInfo } from "@/composables/useAccessStore";
import { clearForbiddenReads } from "@/utils/forbiddenReads";

const RESPONSE_URL = "http://localhost:5080/api/default/summary";

let status = 403;

// The adapter stands in for the network: it answers like the browser does, with the absolute responseURL.
const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
  const response = { status, statusText: "", data: {}, headers: {}, config, request: {} };
  throw new AxiosError(
    `Request failed with status code ${status}`,
    "ERR_BAD_REQUEST",
    config,
    { responseURL: RESPONSE_URL },
    response,
  );
});

const readSummary = () =>
  http().get("/api/default/summary", { rememberForbidden: "default/summary" });

describe("a remembered refusal, on real axios", () => {
  const originalAdapter = axios.defaults.adapter;

  beforeEach(() => {
    axios.defaults.adapter = adapter as any;
    status = 403;
    clearForbiddenReads();
  });

  afterEach(() => {
    axios.defaults.adapter = originalAdapter;
    vi.clearAllMocks();
    clearForbiddenReads();
  });

  it("answers the second identical read with a 403 without sending it", async () => {
    await expect(readSummary()).rejects.toMatchObject({ response: { status: 403 } });
    expect(adapter).toHaveBeenCalledTimes(1);

    await expect(readSummary()).rejects.toMatchObject({
      remembered: true,
      response: { status: 403 },
    });
    expect(adapter).toHaveBeenCalledTimes(1);
  });

  it("records the same access notice for the remembered refusal as for the real one", async () => {
    await readSummary().catch(() => null);
    await readSummary().catch(() => null);

    expect(recordForbidden).toHaveBeenCalledTimes(2);
    const [real, remembered] = recordForbidden.mock.calls.map(([call]) => call);
    expect(remembered.method).toBe(real.method);
    expect(remembered.routeKey).toBe(real.routeKey);
    expect(extractResourceInfo(remembered.url, remembered.method)).toEqual(
      extractResourceInfo(real.url, real.method),
    );
    expect(accessPermission(remembered.method, remembered.url)).toBe(
      accessPermission(real.method, real.url),
    );
    expect(new URL(remembered.url, "http://localhost:5080").href).toBe(RESPONSE_URL);
  });

  it("never remembers a 500", async () => {
    status = 500;
    await readSummary().catch(() => null);
    await readSummary().catch(() => null);

    expect(adapter).toHaveBeenCalledTimes(2);
    expect(recordForbidden).not.toHaveBeenCalled();
  });

  it("sends the read again once the org's refusals are cleared", async () => {
    await readSummary().catch(() => null);
    clearForbiddenReads("other");
    await readSummary().catch(() => null);
    expect(adapter).toHaveBeenCalledTimes(1);

    clearForbiddenReads("default");
    await readSummary().catch(() => null);
    expect(adapter).toHaveBeenCalledTimes(2);
  });
});
