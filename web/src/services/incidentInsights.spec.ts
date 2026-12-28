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
import http from "./http";
import incidentInsights from "./incidentInsights";
import {
  incidentInsightsQuery,
  incidentLabelsQuery,
  recurringIncidentsQuery,
} from "./incidentInsights.queries";

vi.mock("./http");
vi.mock("./service_streams");
vi.mock("./product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/stores", () => ({ default: { state: {} } }));

const ORG = "test-org";
const BASE = "/api/v2/test-org/alerts/incidents";

describe("incident insights service", () => {
  const get = vi.fn().mockResolvedValue({ data: {} });

  beforeEach(() => {
    get.mockClear();
    vi.mocked(http).mockReturnValue({ get } as unknown as ReturnType<typeof http>);
  });

  it("asks for the labels of the given statuses", () => {
    incidentInsights.labels(ORG, ["open", "acknowledged"]);
    expect(get).toHaveBeenLastCalledWith(`${BASE}/labels`, {
      params: { status: "open,acknowledged" },
    });
    incidentInsights.labels(ORG);
    expect(get).toHaveBeenLastCalledWith(`${BASE}/labels`, { params: {} });
  });

  it("asks for recurring groups with the list's filters", () => {
    incidentInsights.recurring(ORG);
    expect(get).toHaveBeenLastCalledWith(`${BASE}/recurring`, {
      params: { days: 30, limit: 50, offset: 0 },
    });
    incidentInsights.recurring(ORG, { severity: ["P1"], owner: "none", days: 7, limit: 20 });
    expect(get).toHaveBeenLastCalledWith(`${BASE}/recurring`, {
      params: { severity: "P1", owner: "none", days: 7, limit: 20, offset: 0 },
    });
    incidentInsights.recurring(ORG, { sort: "last_alert", order: "desc" });
    expect(get).toHaveBeenLastCalledWith(`${BASE}/recurring`, {
      params: { sort: "last_alert", order: "desc", days: 30, limit: 50, offset: 0 },
    });
  });

  it("asks for the insights of a window", () => {
    incidentInsights.insights(ORG, 90);
    expect(get).toHaveBeenLastCalledWith(`${BASE}/insights`, { params: { days: 90 } });
  });

  it("forks the key on every filter", () => {
    expect(incidentLabelsQuery(ORG, ["open", "acknowledged"]).queryKey).toEqual(
      incidentLabelsQuery(ORG, ["acknowledged", "open"]).queryKey,
    );
    expect(incidentLabelsQuery(ORG, ["open"]).queryKey).not.toEqual(
      incidentLabelsQuery(ORG).queryKey,
    );
    expect(recurringIncidentsQuery(ORG, { days: 7, owner: "me" }).queryKey).toEqual([
      "org",
      ORG,
      "incidents",
      "recurring",
      { days: 7, owner: "me" },
    ]);
    expect(incidentInsightsQuery(ORG, 7).queryKey).not.toEqual(
      incidentInsightsQuery(ORG, 30).queryKey,
    );
  });
});
