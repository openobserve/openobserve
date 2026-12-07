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

import { describe, expect, it, vi } from "vitest";

import { LIVE_STALE_TIME, MEDIUM_STALE_TIME } from "@/composables/query/cachePolicy";

import { assistantKeys, assistantSettingsKeys } from "./assistant.querykeys";
import { aiToolsetKeys } from "./ai_toolsets.querykeys";
import assistantSettings from "./assistant_settings";
import {
  assistantGrantsQuery,
  assistantSettingsQuery,
  revokeGrantMutation,
  setToolsetEnabledMutation,
} from "./assistant_settings.queries";

vi.mock("./assistant_settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./assistant_settings")>()),
  default: {
    get: vi.fn().mockResolvedValue(null),
    update: vi.fn().mockResolvedValue(null),
    grants: vi.fn().mockResolvedValue(null),
    revokeGrant: vi.fn(),
    setToolsetEnabled: vi.fn(),
    testToolset: vi.fn(),
  },
}));

const prefix = (key: readonly unknown[], scope: readonly unknown[]) =>
  scope.every((part, i) => key[i] === part);

describe("assistant settings queries", () => {
  it("keeps every read under the settings scope", () => {
    const scope = assistantKeys.settings("acme");
    expect(prefix(assistantSettingsQuery("acme").queryKey, scope)).toBe(true);
    expect(prefix(assistantGrantsQuery("acme").queryKey, scope)).toBe(true);
  });

  it("names a cache tier for each read and never retries the degraded 404", () => {
    expect(assistantSettingsQuery("acme").staleTime).toBe(MEDIUM_STALE_TIME);
    expect(assistantGrantsQuery("acme").staleTime).toBe(LIVE_STALE_TIME);
    expect(assistantSettingsQuery("acme").retry).toBe(false);
  });

  it("does not read without an org", () => {
    expect(assistantSettingsQuery("").enabled).toBe(false);
  });

  it("reads null as the unsupported path", async () => {
    const fn = assistantSettingsQuery("acme").queryFn as () => Promise<unknown>;
    await expect(fn()).resolves.toBeNull();
    expect(assistantSettings.get).toHaveBeenCalledWith("acme");
  });

  it("writes declare the scope they refetch", () => {
    expect(setToolsetEnabledMutation("acme").meta?.invalidates).toEqual([
      aiToolsetKeys.all("acme"),
    ]);
    expect(revokeGrantMutation("acme").meta?.invalidates).toEqual([
      assistantSettingsKeys.grants("acme"),
    ]);
  });
});
