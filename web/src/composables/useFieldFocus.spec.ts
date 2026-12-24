import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, KeepAlive, nextTick, ref } from "vue";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import { createMemoryHistory, createRouter, RouterView, type Router } from "vue-router";
import {
  FIELD_FALLBACK_MS,
  FIELD_HIGHLIGHT_MS,
  FIELD_WAIT_MS,
  useFieldFocus,
} from "./useFieldFocus";

const scrolled: { slug: string | null; options: ScrollIntoViewOptions }[] = [];
const shown = ref(true);
const exact = ref(false);
const standIn = ref(true);

const Shell = defineComponent({
  setup() {
    useFieldFocus("settings");
    return () => h("div", [h(RouterView)]);
  },
});

const Section = defineComponent({
  setup: () => () =>
    h("div", [
      shown.value ? h("div", { "data-field": "scrape_interval" }, "Scrape interval") : null,
      h("div", { "data-field": "max_series_per_query" }, "Max series"),
      exact.value ? h("div", { "data-field": "edit_quota" }, "Edit") : null,
      standIn.value
        ? h("div", { "data-field-for": "quota_time_unit edit_quota", id: "picker" }, "Org")
        : null,
    ]),
});

const Elsewhere = defineComponent({
  setup: () => () => h("div", { "data-field": "scrape_interval" }, "other"),
});

let router: Router;
let wrapper: VueWrapper;

function makeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: "/settings",
        name: "settings",
        component: Shell,
        children: [
          { path: "general", name: "general", component: Section },
          { path: "organization", name: "organizationSettings", component: Section },
        ],
      },
      { path: "/logs", name: "logs", component: Elsewhere },
    ],
  });
}

const field = (slug: string) => document.querySelector<HTMLElement>(`[data-field="${slug}"]`)!;
const pick = (slug: string, intent = "n1", name = "general") =>
  router.push({ name, query: { org_identifier: "acme", field: slug, palette_intent: intent } });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  scrolled.length = 0;
  shown.value = true;
  exact.value = false;
  standIn.value = true;
  Element.prototype.scrollIntoView = function (this: Element, options?: ScrollIntoViewOptions) {
    scrolled.push({ slug: this.getAttribute("data-field"), options: options ?? {} });
  };
  window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as never;
  router = makeRouter();
  await router.push({ name: "general", query: { org_identifier: "acme" } });
  wrapper = mount(
    {
      render: () =>
        h(RouterView, null, {
          default: ({ Component }: { Component: never }) => h(KeepAlive, null, [h(Component)]),
        }),
    },
    { global: { plugins: [router] }, attachTo: document.body },
  );
  await flushPromises();
});

afterEach(() => {
  wrapper.unmount();
  vi.useRealTimers();
});

describe("useFieldFocus", () => {
  it("scrolls the field to the middle, highlights it, and drops field and the nonce from the URL", async () => {
    const replace = vi.spyOn(router, "replace");
    await pick("scrape_interval");
    const push = vi.spyOn(router, "push");
    await flushPromises();

    expect(scrolled).toEqual([
      { slug: "scrape_interval", options: { block: "center", behavior: "smooth" } },
    ]);
    expect(field("scrape_interval").hasAttribute("data-field-focused")).toBe(true);
    expect(field("scrape_interval").className).toContain("ring-focus-ring-accent");
    expect(field("max_series_per_query").hasAttribute("data-field-focused")).toBe(false);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "acme" });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });

  it("treats a slug with selector characters as a plain name, never as a selector", async () => {
    await pick('x"],div[data-field="scrape_interval');
    await flushPromises();
    expect(scrolled).toEqual([]);
    expect(field("scrape_interval").hasAttribute("data-field-focused")).toBe(false);
    vi.advanceTimersByTime(FIELD_WAIT_MS + 1);
    await flushPromises();
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "acme" });
  });

  it("removes the highlight once its time is up", async () => {
    await pick("scrape_interval");
    await flushPromises();
    vi.advanceTimersByTime(FIELD_HIGHLIGHT_MS - 1);
    expect(field("scrape_interval").hasAttribute("data-field-focused")).toBe(true);
    vi.advanceTimersByTime(2);
    expect(field("scrape_interval").hasAttribute("data-field-focused")).toBe(false);
    expect(field("scrape_interval").className).not.toContain("ring-focus-ring-accent");
  });

  it("waits for a field that renders after the section loads", async () => {
    shown.value = false;
    await nextTick();
    await pick("scrape_interval");
    await flushPromises();
    expect(scrolled).toEqual([]);
    expect(router.currentRoute.value.query.field).toBe("scrape_interval");

    vi.advanceTimersByTime(FIELD_WAIT_MS - 500);
    shown.value = true;
    await nextTick();
    await flushPromises();
    expect(scrolled.map((s) => s.slug)).toEqual(["scrape_interval"]);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "acme" });
  });

  it("gives up after the wait, clears the URL and does not scroll", async () => {
    shown.value = false;
    await nextTick();
    await pick("scrape_interval");
    await flushPromises();
    vi.advanceTimersByTime(FIELD_WAIT_MS + 1);
    await flushPromises();
    expect(scrolled).toEqual([]);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "acme" });
    shown.value = true;
    await nextTick();
    await flushPromises();
    expect(scrolled).toEqual([]);
  });

  it("fires again on a repeat pick of the same field", async () => {
    await pick("scrape_interval", "n1");
    await flushPromises();
    await pick("scrape_interval", "n2");
    await flushPromises();
    expect(scrolled.map((s) => s.slug)).toEqual(["scrape_interval", "scrape_interval"]);
  });

  it("moves to another field while already on the section", async () => {
    await pick("scrape_interval");
    await flushPromises();
    await pick("max_series_per_query", "n2");
    await flushPromises();
    expect(scrolled.map((s) => s.slug)).toEqual(["scrape_interval", "max_series_per_query"]);
    expect(field("max_series_per_query").hasAttribute("data-field-focused")).toBe(true);
    expect(field("scrape_interval").hasAttribute("data-field-focused")).toBe(false);
  });

  it("follows a pick that switches to another section of the shell", async () => {
    await pick("max_series_per_query", "n3", "organizationSettings");
    await flushPromises();
    expect(scrolled.map((s) => s.slug)).toEqual(["max_series_per_query"]);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "acme" });
  });

  it("ignores a field query on a route outside its shell", async () => {
    await router.push({ name: "logs", query: { field: "scrape_interval", palette_intent: "n9" } });
    await flushPromises();
    expect(scrolled).toEqual([]);
    expect(router.currentRoute.value.query.field).toBe("scrape_interval");
  });

  it("stops waiting for a field once the URL drops it", async () => {
    shown.value = false;
    await nextTick();
    await pick("scrape_interval");
    await flushPromises();
    await router.push({ name: "organizationSettings", query: { org_identifier: "acme" } });
    await flushPromises();
    shown.value = true;
    await nextTick();
    await flushPromises();
    expect(scrolled).toEqual([]);
    expect(field("scrape_interval").hasAttribute("data-field-focused")).toBe(false);
  });

  it("scrolls without animation when the user prefers reduced motion", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as never;
    await pick("scrape_interval");
    await flushPromises();
    expect(scrolled[0].options).toEqual({ block: "center", behavior: "auto" });
  });

  it("leaves a URL without a field alone", async () => {
    const replace = vi.spyOn(router, "replace");
    await router.push({ name: "general", query: { org_identifier: "acme", tab: "x" } });
    await flushPromises();
    expect(scrolled).toEqual([]);
    expect(replace).not.toHaveBeenCalled();
  });

  describe("a field the page does not render yet", () => {
    const picker = () => document.querySelector<HTMLElement>("#picker")!;

    it("highlights the element standing in for it once the grace time is up", async () => {
      await pick("edit_quota");
      await flushPromises();
      expect(scrolled).toEqual([]);
      expect(router.currentRoute.value.query.field).toBe("edit_quota");

      vi.advanceTimersByTime(FIELD_FALLBACK_MS + 1);
      await flushPromises();
      expect(picker().hasAttribute("data-field-focused")).toBe(true);
      expect(picker().className).toContain("ring-focus-ring-accent");
      vi.advanceTimersByTime(FIELD_WAIT_MS);
      await flushPromises();
      expect(router.currentRoute.value.query).toEqual({ org_identifier: "acme" });
    });

    it("moves the highlight to the field itself when it renders after the stand-in", async () => {
      await pick("edit_quota");
      await flushPromises();
      vi.advanceTimersByTime(FIELD_FALLBACK_MS + 1);
      await flushPromises();
      expect(picker().hasAttribute("data-field-focused")).toBe(true);

      vi.advanceTimersByTime(500);
      exact.value = true;
      await nextTick();
      await flushPromises();
      expect(field("edit_quota").hasAttribute("data-field-focused")).toBe(true);
      expect(field("edit_quota").className).toContain("ring-focus-ring-accent");
      expect(picker().hasAttribute("data-field-focused")).toBe(false);
      expect(picker().className).not.toContain("ring-focus-ring-accent");
      expect(router.currentRoute.value.query).toEqual({ org_identifier: "acme" });
    });

    it("prefers the field itself when it renders within the grace time", async () => {
      await pick("edit_quota");
      await flushPromises();
      vi.advanceTimersByTime(FIELD_FALLBACK_MS - 100);
      exact.value = true;
      await nextTick();
      await flushPromises();
      expect(field("edit_quota").hasAttribute("data-field-focused")).toBe(true);
      vi.advanceTimersByTime(FIELD_WAIT_MS);
      expect(picker().hasAttribute("data-field-focused")).toBe(false);
    });

    it("gives up without a stand-in, and ignores one that names other fields", async () => {
      standIn.value = false;
      await nextTick();
      await pick("edit_quota");
      await flushPromises();
      vi.advanceTimersByTime(FIELD_WAIT_MS + 1);
      await flushPromises();
      expect(scrolled).toEqual([]);
      expect(router.currentRoute.value.query).toEqual({ org_identifier: "acme" });

      standIn.value = true;
      await nextTick();
      shown.value = false;
      await nextTick();
      await pick("scrape_interval", "n5");
      await flushPromises();
      vi.advanceTimersByTime(FIELD_WAIT_MS + 1);
      await flushPromises();
      expect(picker().hasAttribute("data-field-focused")).toBe(false);
      expect(scrolled).toEqual([]);
    });
  });
});
