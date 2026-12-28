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

import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createRouter, createWebHistory, type Router } from "vue-router";
import useRoutes from "@/composables/shared/router";

vi.mock("@/utils/zincutils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/zincutils")>()),
  routeGuard: vi.fn((_to: any, _from: any, next: any) => next()),
}));

describe("a Traces URL with no tab", () => {
  const openMetrics = async () => {
    const { homeChildRoutes } = useRoutes();
    const { beforeEnter } = homeChildRoutes.find((route: any) => route.name === "traces")!;
    const Page = { template: "<div />" };
    const router = createRouter({
      history: createWebHistory(),
      routes: [
        { path: "/start", component: Page },
        { path: "/metrics", component: Page },
        { path: "/traces", name: "traces", component: Page, beforeEnter },
      ],
    });
    onTestFinished(() => router.options.history.destroy());
    await router.push("/start");
    await router.push("/metrics");
    return router;
  };
  const go = (router: Router, delta: number) =>
    new Promise<void>((resolve) => {
      const stop = router.afterEach(() => {
        stop();
        resolve();
      });
      router.go(delta);
    });

  it("keeps the page a link was followed from in history", async () => {
    const router = await openMetrics();
    await router.push("/traces?stream=default");
    expect(router.currentRoute.value.fullPath).toBe("/traces?stream=default&tab=spans");
    await go(router, -1);
    expect(router.currentRoute.value.path).toBe("/metrics");
  });

  it("keeps a page whose URL the browser re-encoded when Back returned to it", async () => {
    const router = await openMetrics();
    await router.push({ path: "/metrics", query: { v: "it's" } });
    await router.push("/start");
    await go(router, -1);
    await router.push("/traces?stream=default");
    await go(router, -1);
    expect(router.currentRoute.value.path).toBe("/metrics");
    expect(router.currentRoute.value.query.v).toBe("it's");
  });

  it("still takes the page's place when the caller asked to replace it", async () => {
    const router = await openMetrics();
    await router.replace("/traces?stream=default");
    await go(router, -1);
    expect(router.currentRoute.value.path).toBe("/start");
  });

  it("is rewritten in place on Back, so Forward survives", async () => {
    const router = await openMetrics();
    await router.push("/traces?tab=spans");
    // An entry written before the tab was in the URL.
    router.options.history.replace("/traces?stream=default");
    const position = router.options.history.state.position;
    await router.push("/start");
    await go(router, -1);
    expect(router.currentRoute.value.fullPath).toBe("/traces?stream=default&tab=spans");
    expect(router.options.history.state.position).toBe(position);
    await go(router, 1);
    expect(router.currentRoute.value.path).toBe("/start");
  });
});
