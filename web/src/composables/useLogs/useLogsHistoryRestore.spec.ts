//  Copyright 2026 OpenObserve Inc.

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.

// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter, createWebHistory, type Router } from "vue-router";
import { markStreamPick } from "@/components/commandPalette/streamPick";
import { useLogsHistoryRestore } from "./useLogsHistoryRestore";

const Stub = { template: "<div />" };

const makeRouter = async () => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/logs", name: "logs", component: Stub },
      { path: "/home", name: "home", component: Stub },
    ],
  });
  await router.push({ name: "logs", query: { stream: "app", query: "A" } });
  return router;
};

let stop: (() => void) | undefined;

afterEach(() => stop?.());

// Its own function, so no variable of the test keeps the page alive.
const visitAndLeave = (router: Router) => {
  const page = { restored: 0, stream: "app" };
  const leave = useLogsHistoryRestore(
    router,
    () => page.restored++,
    () => page.stream,
  );
  leave();
  return new WeakRef(page);
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("useLogsHistoryRestore", () => {
  it("restores when Back moves between two Logs searches", async () => {
    const router = await makeRouter();
    const onRestore = vi.fn();
    stop = useLogsHistoryRestore(router, onRestore);
    await router.push({ name: "logs", query: { stream: "app", query: "B" } });
    router.back();
    await settle();
    expect(onRestore).toHaveBeenCalledTimes(1);
    router.forward();
    await settle();
    expect(onRestore).toHaveBeenCalledTimes(2);
  });

  it("does not restore for a deliberate push", async () => {
    const router = await makeRouter();
    const onRestore = vi.fn();
    stop = useLogsHistoryRestore(router, onRestore);
    await router.push({ name: "logs", query: { stream: "app", query: "B" } });
    await settle();
    expect(onRestore).not.toHaveBeenCalled();
  });

  it("restores when a link moves the open page to a stream it does not show", async () => {
    const router = await makeRouter();
    const onRestore = vi.fn();
    let shown = "app";
    stop = useLogsHistoryRestore(router, onRestore, () => shown);
    await router.push({ name: "logs", query: { stream: "web" } });
    await settle();
    expect(onRestore).toHaveBeenCalledTimes(1);
    shown = "api";
    await router.push({ name: "logs", query: { stream: "api" } });
    await settle();
    expect(onRestore).toHaveBeenCalledTimes(1);
    await router.push({ name: "logs", query: { stream: "db", type: "search_history_re_apply" } });
    await settle();
    expect(onRestore).toHaveBeenCalledTimes(1);
  });

  it("restores a Command K pick after AI chat, and a pick of the stream the URL already names", async () => {
    const router = await makeRouter();
    const onRestore = vi.fn();
    stop = useLogsHistoryRestore(router, onRestore, () => "app");
    await router.push({ name: "logs", query: { stream: "web", type: "ai_chat_query" } });
    await settle();
    expect(onRestore).not.toHaveBeenCalled();
    await router.push({ name: "logs", query: { stream: "db" } });
    await settle();
    expect(onRestore).toHaveBeenCalledTimes(1);
    markStreamPick({ name: "logs", query: { stream: "db" } });
    await router.push({ name: "logs", query: { stream: "db", org_identifier: "o" } });
    markStreamPick(null);
    await settle();
    expect(onRestore).toHaveBeenCalledTimes(2);
  });

  it("does not restore when Back leaves for another page", async () => {
    const router = await makeRouter();
    await router.push({ name: "home" });
    await router.push({ name: "logs", query: { stream: "app", query: "B" } });
    const onRestore = vi.fn();
    stop = useLogsHistoryRestore(router, onRestore);
    router.back();
    await settle();
    expect(onRestore).not.toHaveBeenCalled();
  });

  it("does not restore when Back only changes view state", async () => {
    const router = await makeRouter();
    const onRestore = vi.fn();
    stop = useLogsHistoryRestore(router, onRestore);
    await router.push({ name: "logs", query: { stream: "app", query: "A", page: "2" } });
    router.back();
    await settle();
    expect(onRestore).not.toHaveBeenCalled();
  });

  it("stops listening after cleanup", async () => {
    const router = await makeRouter();
    const onRestore = vi.fn();
    useLogsHistoryRestore(router, onRestore)();
    await router.push({ name: "logs", query: { stream: "app", query: "B" } });
    router.back();
    await settle();
    expect(onRestore).not.toHaveBeenCalled();
  });

  it("releases the page after cleanup, though browser history keeps its listeners", async () => {
    const router = createRouter({
      history: createWebHistory(),
      routes: [{ path: "/logs", name: "logs", component: Stub }],
    });
    const page = visitAndLeave(router);
    await settle();
    setFlagsFromString("--expose_gc");
    runInNewContext("gc")();
    const kept = page.deref();
    router.options.history.destroy();
    expect(kept).toBeUndefined();
  });
});
