import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import {
  createMemoryHistory,
  createRouter,
  isNavigationFailure,
  NavigationFailureType,
} from "vue-router";
import { blockPaletteCreateWhile, watchPaletteAdd, watchPaletteOption } from "./paletteIntent";

const page = { render: () => null };

async function setup(startAt: string) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/streams", name: "streams", component: page },
      { path: "/dashboards", name: "dashboards", component: page },
    ],
  });
  await router.push(startAt);
  const replace = vi.spyOn(router, "replace");
  const apply = vi.fn();
  const stop = watchPaletteOption(router, () => router.currentRoute.value.query, "type", apply, {
    routeName: () => router.currentRoute.value.name,
  });
  return { router, replace, apply, stop };
}

describe("watchPaletteOption", () => {
  let stop: (() => void) | undefined;
  afterEach(() => stop?.());

  it("applies a pick on its own page and drops the nonce", async () => {
    const ctx = await setup("/streams");
    stop = ctx.stop;
    await ctx.router.push("/streams?type=logs&palette_intent=a");
    await flushPromises();
    expect(ctx.apply).toHaveBeenCalledTimes(1);
    expect(ctx.router.currentRoute.value.query).toEqual({ type: "logs" });
  });

  it("ignores a pick that carries the reader to another page", async () => {
    const ctx = await setup("/streams");
    stop = ctx.stop;
    await ctx.router.push("/dashboards?type=logs&palette_intent=a");
    await flushPromises();
    expect(ctx.apply).not.toHaveBeenCalled();
    expect(ctx.replace).not.toHaveBeenCalled();
    expect(ctx.router.currentRoute.value.query).toEqual({
      type: "logs",
      palette_intent: "a",
    });
  });
});

describe("watchPaletteAdd", () => {
  let stop: (() => void) | undefined;
  afterEach(() => stop?.());

  async function setupAdd(startAt: string) {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/streams", name: "streams", component: page },
        { path: "/dashboards", name: "dashboards", component: page },
      ],
    });
    await router.push(startAt);
    const open = vi.fn();
    stop = watchPaletteAdd(router, () => router.currentRoute.value.query, open, {
      routeName: () => router.currentRoute.value.name,
    });
    return { router, open };
  }

  it("opens on arrival with the pick and drops both params", async () => {
    const ctx = await setupAdd("/streams?action=add&palette_intent=a&org_identifier=o");
    await flushPromises();
    expect(ctx.open).toHaveBeenCalledTimes(1);
    expect(ctx.router.currentRoute.value.query).toEqual({ org_identifier: "o" });
  });

  it("opens again on a repeat pick while the page stays open", async () => {
    const ctx = await setupAdd("/streams");
    await ctx.router.push("/streams?action=add&palette_intent=a");
    await flushPromises();
    await ctx.router.push("/streams?action=add&palette_intent=b");
    await flushPromises();
    expect(ctx.open).toHaveBeenCalledTimes(2);
    expect(ctx.router.currentRoute.value.query).toEqual({});
  });

  it("leaves an action=add that carries no nonce to the page's own button", async () => {
    const ctx = await setupAdd("/streams");
    await ctx.router.push("/streams?action=add");
    await flushPromises();
    expect(ctx.open).not.toHaveBeenCalled();
    expect(ctx.router.currentRoute.value.query).toEqual({ action: "add" });
  });

  it("opens for another named action only when asked to", async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/streams", name: "streams", component: page }],
    });
    await router.push("/streams");
    const open = vi.fn();
    stop = watchPaletteAdd(router, () => router.currentRoute.value.query, open, {
      action: "addFolder",
      routeName: () => router.currentRoute.value.name,
    });
    await router.push("/streams?action=add&palette_intent=a");
    await flushPromises();
    expect(open).not.toHaveBeenCalled();
    await router.push("/streams?action=addFolder&palette_intent=b");
    await flushPromises();
    expect(open).toHaveBeenCalledTimes(1);
    expect(router.currentRoute.value.query).toEqual({});
  });

  it("ignores a pick that carries the reader to another page", async () => {
    const ctx = await setupAdd("/streams");
    await ctx.router.push("/dashboards?action=add&palette_intent=a");
    await flushPromises();
    expect(ctx.open).not.toHaveBeenCalled();
  });
});

describe("blockPaletteCreateWhile", () => {
  let stop: (() => void) | undefined;
  afterEach(() => stop?.());

  async function guarded(startAt: string, open: { value: boolean }) {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/streams", name: "streams", component: page },
        { path: "/dashboards", name: "dashboards", component: page },
      ],
    });
    await router.push(startAt);
    const onBlocked = vi.fn();
    stop = blockPaletteCreateWhile(router, () => open.value, onBlocked, {
      routeName: () => router.currentRoute.value.name,
    });
    return { router, onBlocked };
  }

  it("turns a fresh add pick back to the current URL while the form is open", async () => {
    const ctx = await guarded("/streams?action=update&name=a", { value: true });
    const failure = await ctx.router.push("/streams?action=add&palette_intent=p1");
    await flushPromises();
    expect(ctx.router.currentRoute.value.fullPath).toBe("/streams?action=update&name=a");
    expect(ctx.onBlocked).toHaveBeenCalledTimes(1);
    // The palette closes on this result, as for a pick of the page it is already on.
    expect(isNavigationFailure(failure, NavigationFailureType.duplicated)).toBe(true);
  });

  it("turns an import pick back the same way", async () => {
    const ctx = await guarded("/streams?action=update&name=a", { value: true });
    await ctx.router.push("/streams?action=import&palette_intent=p1");
    await flushPromises();
    expect(ctx.router.currentRoute.value.query.action).toBe("update");
    expect(ctx.onBlocked).toHaveBeenCalledTimes(1);
  });

  it("lets the pick through while the form is closed", async () => {
    const ctx = await guarded("/streams", { value: false });
    await ctx.router.push("/streams?action=add&palette_intent=p1");
    expect(ctx.router.currentRoute.value.query.action).toBe("add");
    expect(ctx.onBlocked).not.toHaveBeenCalled();
  });

  it("lets the page's own follow-up navigation for an accepted pick through", async () => {
    const open = { value: false };
    const ctx = await guarded("/streams", open);
    await ctx.router.push("/streams?action=add&palette_intent=p1");
    open.value = true;
    await ctx.router.push("/streams?action=add&type=slack&palette_intent=p1");
    expect(ctx.router.currentRoute.value.query.type).toBe("slack");
    expect(ctx.onBlocked).not.toHaveBeenCalled();
  });

  it("does not touch navigations without a nonce, other actions or other pages", async () => {
    const ctx = await guarded("/streams?action=update&name=a", { value: true });
    await ctx.router.push("/streams?action=add");
    expect(ctx.router.currentRoute.value.query.action).toBe("add");
    await ctx.router.push("/streams?action=update&name=b&palette_intent=p1");
    expect(ctx.router.currentRoute.value.query.name).toBe("b");
    await ctx.router.push("/dashboards?action=add&palette_intent=p2");
    expect(ctx.router.currentRoute.value.name).toBe("dashboards");
    expect(ctx.onBlocked).not.toHaveBeenCalled();
  });

  it("stops guarding once unregistered", async () => {
    const ctx = await guarded("/streams?action=update&name=a", { value: true });
    stop?.();
    await ctx.router.push("/streams?action=add&palette_intent=p1");
    expect(ctx.router.currentRoute.value.query.action).toBe("add");
    expect(ctx.onBlocked).not.toHaveBeenCalled();
  });
});
