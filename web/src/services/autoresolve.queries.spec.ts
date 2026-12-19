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

import { afterEach, describe, expect, it, vi } from "vitest";
import autoresolve from "./autoresolve";
import { autoresolveKeys } from "./autoresolve.querykeys";
import {
  removeAutoResolveSavedTriggerMutation,
  setAutoResolveSavedTriggerEnabledMutation,
} from "./autoresolve.queries";
import { queryClient } from "@/composables/query/queryClient";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";
import type { AutoResolveSaved } from "./autoresolve";

const ORG = "org1";
const link = autoresolveSavedTrigger({ id: "t-1", alert_id: "a-5xx", enabled: true });
const saved = autoresolveSaved({ id: "ar-1", triggers: [link] });
const forAlert = autoresolveKeys.savedForAlert(ORG, "a-5xx");
const rows = () => queryClient.getQueryData<AutoResolveSaved[]>(forAlert);

afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
});

// The alert's switch reads this list; left stale, it swings back on until the refetch lands.
describe("a link write updates the alert's rows at once", () => {
  it("switching a link off shows it off in the alert's rows", async () => {
    queryClient.setQueryData(forAlert, [saved]);
    const off = { ...saved, triggers: [{ ...link, enabled: false }] };
    vi.spyOn(autoresolve, "setSavedTriggerEnabled").mockResolvedValue({ data: off } as any);
    const options = setAutoResolveSavedTriggerEnabledMutation(ORG);
    await (options.mutationFn as any)({ id: "ar-1", triggerId: "t-1", enabled: false });
    expect(rows()?.[0].triggers[0].enabled).toBe(false);
  });

  it("removing the link drops the AutoResolve from that alert's rows", async () => {
    queryClient.setQueryData(forAlert, [saved]);
    vi.spyOn(autoresolve, "removeSavedTrigger").mockResolvedValue({
      data: { ...saved, triggers: [] },
    } as any);
    const options = removeAutoResolveSavedTriggerMutation(ORG);
    await (options.mutationFn as any)({ id: "ar-1", triggerId: "t-1" });
    expect(rows()).toEqual([]);
  });
});
