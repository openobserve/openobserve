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

const service = vi.hoisted(() => ({
  listEnvironments: vi.fn(),
  listGlobalVariables: vi.fn(),
}));

vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: "acme" } } }),
}));
vi.mock("@/services/synthetics", () => ({ default: service }));

import { useSharedVariables } from "./useSharedVariables";

describe("useSharedVariables", () => {
  beforeEach(() => {
    service.listEnvironments.mockReset();
    service.listGlobalVariables.mockReset();
  });

  it("keeps the open global list when listing environments is refused", async () => {
    service.listEnvironments.mockRejectedValue({ response: { status: 403 } });
    service.listGlobalVariables.mockResolvedValue({ data: [{ name: "BASE_URL" }] });

    const shared = useSharedVariables();
    await shared.refresh();

    expect(shared.environments.value).toEqual([]);
    expect(shared.globals.value.map((v) => v.name)).toEqual(["BASE_URL"]);
    expect(shared.loaded.value).toBe(true);
  });

  it("environmentsLoaded is false when the environment list is refused, while loaded stays true", async () => {
    service.listEnvironments.mockRejectedValue({ response: { status: 403 } });
    service.listGlobalVariables.mockResolvedValue({ data: [{ name: "BASE_URL" }] });

    const shared = useSharedVariables();
    await shared.refresh();

    expect(shared.environmentsLoaded.value).toBe(false);
    expect(shared.loaded.value).toBe(true);
  });

  it("reports nothing loaded when both lists fail", async () => {
    service.listEnvironments.mockRejectedValue(new Error("down"));
    service.listGlobalVariables.mockRejectedValue(new Error("down"));

    const shared = useSharedVariables();
    await shared.refresh();

    expect(shared.globals.value).toEqual([]);
    expect(shared.loaded.value).toBe(false);
  });

  describe("knownNamesFor", () => {
    const environments = [{ id: "stg", name: "staging", variables: [{ name: "HOST" }] }];
    const check = {
      environments: ["stg"],
      variables: [{ name: "LOCAL", value: "" }],
      secrets: [{ name: "TOKEN", value: "" }],
    };

    it("lists every tier the check resolves, its own secrets included", async () => {
      service.listEnvironments.mockResolvedValue({ data: environments });
      service.listGlobalVariables.mockResolvedValue({ data: [{ name: "BASE_URL" }] });
      const shared = useSharedVariables();
      expect(shared.knownNamesFor(check)).toBeUndefined();
      await shared.refresh();
      expect([...shared.knownNamesFor(check)!].sort()).toEqual([
        "BASE_URL",
        "HOST",
        "LOCAL",
        "TOKEN",
      ]);
    });

    it.each([
      ["environments", "listEnvironments"],
      ["globals", "listGlobalVariables"],
    ] as const)("knows nothing for sure when the %s cannot be listed", async (_label, refused) => {
      service.listEnvironments.mockResolvedValue({ data: environments });
      service.listGlobalVariables.mockResolvedValue({ data: [] });
      service[refused].mockRejectedValue({ response: { status: 403 } });
      const shared = useSharedVariables();
      await shared.refresh();
      expect(shared.knownNamesFor(check)).toBeUndefined();
    });

    it("knows nothing for sure when a chosen environment is hidden from the user", async () => {
      service.listEnvironments.mockResolvedValue({ data: environments });
      service.listGlobalVariables.mockResolvedValue({ data: [] });
      const shared = useSharedVariables();
      await shared.refresh();
      expect(shared.knownNamesFor({ environments: ["stg", "hidden"] })).toBeUndefined();
    });
  });
});
