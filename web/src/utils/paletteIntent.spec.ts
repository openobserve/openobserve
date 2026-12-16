import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import { watchPaletteOption } from "./paletteIntent";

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
