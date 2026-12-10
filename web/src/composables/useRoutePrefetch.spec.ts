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

import { describe, expect, it, vi, beforeEach } from "vitest";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import useRoutePrefetch from "./useRoutePrefetch";

let router: Router;
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => router,
}));

const page = () => vi.fn(() => Promise.resolve({ default: { render: () => null } }));

describe("useRoutePrefetch", () => {
  let shell: ReturnType<typeof page>;
  let users: ReturnType<typeof page>;
  let groups: ReturnType<typeof page>;
  let logs: ReturnType<typeof page>;
  let results: ReturnType<typeof page>;

  beforeEach(() => {
    shell = page();
    users = page();
    groups = page();
    logs = page();
    results = page();
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/logs", component: logs, meta: { prefetch: [results] } },
        {
          path: "/iam",
          name: "iam",
          component: shell,
          redirect: (to) => ({ name: "users", query: to.query }),
          children: [
            { path: "users", name: "users", component: users },
            { path: "groups", name: "groups", component: groups },
          ],
        },
        { path: "/old-iam", redirect: "/iam" },
      ],
    });
  });

  it("loads the chunk of a plain route", async () => {
    await useRoutePrefetch().prefetchRoute("/logs");
    expect(logs).toHaveBeenCalledTimes(1);
  });

  it("also loads the chunks a route lists in meta.prefetch", async () => {
    await useRoutePrefetch().prefetchRoute("/logs");
    expect(results).toHaveBeenCalledTimes(1);
  });

  it("follows a redirect and loads every matched component of its target", async () => {
    await useRoutePrefetch().prefetchRoute("/iam");
    expect(shell).toHaveBeenCalledTimes(1);
    expect(users).toHaveBeenCalledTimes(1);
    expect(groups).not.toHaveBeenCalled();
  });

  it("follows a chain of redirects", async () => {
    await useRoutePrefetch().prefetchRoute("/old-iam");
    expect(users).toHaveBeenCalledTimes(1);
  });

  it("settles without loading anything for an unknown path", async () => {
    await expect(useRoutePrefetch().prefetchRoute("/nowhere")).resolves.toBeDefined();
    expect(logs).not.toHaveBeenCalled();
  });
});
