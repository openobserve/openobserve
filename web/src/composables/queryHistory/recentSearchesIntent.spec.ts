import { describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { mount, flushPromises } from "@vue/test-utils";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import { RECENT_SEARCHES_ACTION, useRecentSearchesIntent } from "./recentSearchesIntent";

const view = { render: () => null };

async function setup(initial: string) {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { name: "logs", path: "/logs", component: view },
      { name: "other", path: "/other", component: view },
    ],
  });
  await router.push(initial);
  const show = vi.fn();
  const wrapper = mount(
    defineComponent({
      setup() {
        useRecentSearchesIntent(router, show);
        return () => h("div");
      },
    }),
    { global: { plugins: [router] } },
  );
  await flushPromises();
  return { router, show, wrapper };
}

const pick = (nonce: string) =>
  `/logs?org_identifier=acme&action=${RECENT_SEARCHES_ACTION}&palette_intent=${nonce}`;

describe("useRecentSearchesIntent", () => {
  it("opens the drawer once on arrival and drops the intent from the URL", async () => {
    const { router, show } = await setup(pick("n1"));
    expect(show).toHaveBeenCalledTimes(1);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "acme" });
  });

  it("opens it again on a repeat pick made while already on the page", async () => {
    const { router, show } = await setup("/logs?org_identifier=acme");
    expect(show).not.toHaveBeenCalled();
    await router.push(pick("n1"));
    await flushPromises();
    expect(show).toHaveBeenCalledTimes(1);
    await router.push(pick("n2"));
    await flushPromises();
    expect(show).toHaveBeenCalledTimes(2);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "acme" });
  });

  it("ignores the action when it did not come from a Command K pick", async () => {
    const { router, show } = await setup(`/logs?action=${RECENT_SEARCHES_ACTION}`);
    expect(show).not.toHaveBeenCalled();
    expect(router.currentRoute.value.query.action).toBe(RECENT_SEARCHES_ACTION);
  });

  it("ignores another action", async () => {
    const { show } = await setup("/logs?action=add&palette_intent=n1");
    expect(show).not.toHaveBeenCalled();
  });

  it("does not open once the page has been left", async () => {
    const { router, show } = await setup("/logs?org_identifier=acme");
    await router.push(`/other?action=${RECENT_SEARCHES_ACTION}&palette_intent=n9`);
    await flushPromises();
    expect(show).not.toHaveBeenCalled();
  });

  it("waits for the host to mount before showing", async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ name: "logs", path: "/logs", component: view }],
    });
    await router.push(pick("n1"));
    let mountedAtShow: boolean | null = null;
    const state = { mounted: false };
    const wrapper = mount(
      defineComponent({
        setup() {
          useRecentSearchesIntent(router, () => {
            mountedAtShow = state.mounted;
          });
          return () => h("div", { ref: () => (state.mounted = true) });
        },
      }),
      { global: { plugins: [router] } },
    );
    await flushPromises();
    expect(wrapper.exists()).toBe(true);
    expect(mountedAtShow).toBe(true);
  });

  it("tolerates a missing router", () => {
    expect(() =>
      mount(
        defineComponent({
          setup() {
            useRecentSearchesIntent(undefined, vi.fn());
            return () => h("div");
          },
        }),
      ),
    ).not.toThrow();
  });
});
