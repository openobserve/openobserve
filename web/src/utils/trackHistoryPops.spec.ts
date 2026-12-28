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

import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { createWebHistory, createRouter, type Router } from "vue-router";
import { useLogsHistoryRestore } from "@/composables/useLogs/useLogsHistoryRestore";
import { useTracesHistoryRestore } from "@/composables/useTracesHistoryRestore";

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

// In its own function, so no variable of the test still points at the page.
const openAndClose = (
  restore: (router: Router, onRestore: () => void) => () => void,
  router: Router,
) => {
  const page = { restored: 0 };
  restore(router, () => void page.restored++)();
  return new WeakRef(page);
};

describe("trackHistoryPops", () => {
  it.each([
    ["Logs", useLogsHistoryRestore],
    ["Traces", useTracesHistoryRestore],
  ])(
    "lets go of a closed %s page, though vue-router keeps the listener",
    async (_name, restore) => {
      const router = createRouter({
        history: createWebHistory(),
        routes: [{ path: "/", component: { template: "<div />" } }],
      });
      const page = openAndClose(restore, router);
      await new Promise((resolve) => setTimeout(resolve));
      collectGarbage();
      expect(page.deref()).toBeUndefined();
      expect(router.options.history).toBeDefined();
    },
  );
});
