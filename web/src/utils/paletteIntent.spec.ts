import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import { watchPaletteAdd, watchPaletteOption } from "./paletteIntent";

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
