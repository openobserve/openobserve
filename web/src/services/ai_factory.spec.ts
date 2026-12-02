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

import { beforeEach, describe, expect, it, vi } from "vitest";

import aiFactoryService from "./ai_factory";
import http from "./http";

vi.mock("./http", () => {
  const mockClient = { get: vi.fn(), put: vi.fn() };
  return { default: vi.fn(() => mockClient) };
});

const RANGE = { start: 1_764_000_000_000_000, end: 1_764_003_600_000_000 };

describe("ai_factory service", () => {
  const client = (http as unknown as ReturnType<typeof vi.fn>)();
  const call = (fn: "get" | "put") => (client[fn] as ReturnType<typeof vi.fn>).mock.calls[0];

  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["getOverview", "/api/o/ai_factory/overview"],
    ["getAttribution", "/api/o/ai_factory/attribution"],
    ["getRacks", "/api/o/ai_factory/racks"],
    ["getTenants", "/api/o/ai_factory/tenants"],
  ] as const)("%s GETs %s with start and end in microseconds", (method, url) => {
    aiFactoryService[method]("o", RANGE);
    expect(call("get")[0]).toBe(url);
    expect(call("get")[1].params).toEqual(RANGE);
  });

  it("sends the tenant only when set", () => {
    aiFactoryService.getOverview("o", { ...RANGE, tenant: "acme" });
    expect(call("get")[1].params).toEqual({ ...RANGE, tenant: "acme" });
    vi.clearAllMocks();
    aiFactoryService.getOverview("o", { ...RANGE, tenant: "" });
    expect(call("get")[1].params).toEqual(RANGE);
  });

  it("puts the entity id in the path, encoded", () => {
    aiFactoryService.getRack("o", "r 01/a", RANGE);
    expect(call("get")[0]).toBe("/api/o/ai_factory/racks/r%2001%2Fa");
    vi.clearAllMocks();
    aiFactoryService.getHost("o", "h1", RANGE);
    expect(call("get")[0]).toBe("/api/o/ai_factory/hosts/h1");
    vi.clearAllMocks();
    aiFactoryService.getGpu("o", "GPU-abc", RANGE);
    expect(call("get")[0]).toBe("/api/o/ai_factory/gpus/GPU-abc");
    vi.clearAllMocks();
    aiFactoryService.getWorkload("o", "w:1", RANGE);
    expect(call("get")[0]).toBe("/api/o/ai_factory/workloads/w%3A1");
    vi.clearAllMocks();
    aiFactoryService.getTenant("o", "acme", RANGE);
    expect(call("get")[0]).toBe("/api/o/ai_factory/tenants/acme");
  });

  it("passes kind to the workloads list only when given", () => {
    aiFactoryService.getWorkloads("o", RANGE, "inference");
    expect(call("get")[1].params).toEqual({ ...RANGE, kind: "inference" });
    vi.clearAllMocks();
    aiFactoryService.getWorkloads("o", RANGE);
    expect(call("get")[1].params).toEqual(RANGE);
  });

  it("reads incident impact under the incident id", () => {
    aiFactoryService.getIncidentImpact("o", "inc-1");
    expect(call("get")[0]).toBe("/api/o/ai_factory/incidents/inc-1/impact");
  });

  it("GETs settings without a range and PUTs the whole document", () => {
    aiFactoryService.getSettings("o");
    expect(call("get")[0]).toBe("/api/o/ai_factory/settings");
    const document = {
      site: {
        name: "s",
        site_meter_id: "",
        cooling_meter_ids: [],
        energy_price_per_kwh: null,
        currency: "USD",
      },
      tenants: [],
      thresholds: { tensor_floor: 0.05 },
      rate_cards: [],
      slas: [],
    };
    aiFactoryService.putSettings("o", document);
    expect(call("put")[0]).toBe("/api/o/ai_factory/settings");
    expect(call("put")[1]).toBe(document);
  });
});
