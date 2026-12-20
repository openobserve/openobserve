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
import { createStore } from "vuex";

const mockConfig = vi.hoisted(() => ({ isEnterprise: "false", isCloud: "false" }));
vi.mock("@/aws-exports", () => ({ default: mockConfig }));

vi.mock("@/services/passwordPolicy", () => ({
  default: { getComplexity: vi.fn() },
}));

const store = createStore({
  state: {
    selectedOrganization: { identifier: "default" },
    zoConfig: { meta_org: "_meta" },
  },
});

vi.mock("vuex", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vuex")>();
  return { ...actual, useStore: () => store };
});

vi.mock("@/types/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/types/i18n")>()),
  useI18nTyped: () => ({ t: (key: string) => key }),
}));

import passwordPolicyService from "@/services/passwordPolicy";
import { DEFAULT_COMPLEXITY } from "@/utils/passwordComplexity";
import { resetPasswordComplexityCache, usePasswordComplexity } from "./usePasswordComplexity";

describe("usePasswordComplexity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPasswordComplexityCache();
    mockConfig.isEnterprise = "false";
  });

  it("skips the API call and returns DEFAULT_COMPLEXITY on OSS builds", async () => {
    const { complexity, loaded, load } = usePasswordComplexity();

    await load();

    expect(passwordPolicyService.getComplexity).not.toHaveBeenCalled();
    expect(loaded.value).toBe(false);
    expect(complexity.value).toEqual(DEFAULT_COMPLEXITY);
  });

  it("fetches complexity from the API on enterprise builds", async () => {
    mockConfig.isEnterprise = "true";
    const strict = { ...DEFAULT_COMPLEXITY, min_length: 12, require_uppercase: true };
    (passwordPolicyService.getComplexity as any).mockResolvedValue({ data: strict });

    const { complexity, loaded, load } = usePasswordComplexity();

    await load();

    expect(passwordPolicyService.getComplexity).toHaveBeenCalledWith("default");
    expect(loaded.value).toBe(true);
    expect(complexity.value).toEqual(strict);
  });
});
