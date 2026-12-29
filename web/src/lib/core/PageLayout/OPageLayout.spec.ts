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

import { describe, it, expect, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import { defineComponent, h, KeepAlive, nextTick, ref } from "vue";
import OPageLayout from "./OPageLayout.vue";
import { provideFeatureLock } from "@/composables/useFeatureLock";
import { PAGE_ENTRANCE_KEY } from "./pageEntrance";

vi.mock("vue-router", () => ({ useRouter: () => ({ push: vi.fn(), back: vi.fn() }) }));

const breakpoint = vi.hoisted(() => ({ isMobile: null as unknown as { value: boolean } }));
vi.mock("@/composables/useBreakpoint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useBreakpoint")>();
  const { ref } = await import("vue");
  breakpoint.isMobile = ref(false);
  return { ...actual, default: () => ({ ...actual.default(), isMobile: breakpoint.isMobile }) };
});

const i18n = createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false });

const SLIDE = "motion-safe:slide-in-from-bottom-1";

const mountLayout = (entering?: () => boolean) =>
  mount(OPageLayout, {
    props: { title: "Page" },
    slots: { default: '<div data-test="page-body-content" />' },
    global: { plugins: [i18n], provide: entering ? { [PAGE_ENTRANCE_KEY]: entering } : {} },
  });
const bodyOf = (root: { find: (s: string) => { element: Element } }) =>
  root.find('[data-test="page-body-content"]').element.parentElement!;

describe("OPageLayout entrance", () => {
  it("slides the body in while the header stays still", () => {
    const wrapper = mountLayout();
    const body = wrapper.find('[data-test="page-body-content"]').element.parentElement!;

    expect(body.className).toContain("motion-safe:slide-in-from-bottom-1");
    expect(wrapper.find("header, [data-test*='header']").classes()).not.toContain(
      "motion-safe:slide-in-from-bottom-1",
    );
  });

  it("clips the sliding body at the layout root so the page's scroll box never overflows", () => {
    const root = bodyOf(mountLayout()).parentElement!;

    expect(root.classList).toContain("h-full");
    expect(root.classList).toContain("overflow-y-clip");
  });

  it("shows the license message without the slide while the page is locked", () => {
    const wrapper = mount(
      defineComponent({
        setup() {
          provideFeatureLock(ref("synthetics"));
          return () => h(OPageLayout, { title: "Page" }, { default: () => h("div") });
        },
      }),
      { global: { plugins: [i18n] } },
    );

    expect(wrapper.find('[data-test="page-layout-license-locked"]').exists()).toBe(true);
    expect(wrapper.html()).not.toContain("slide-in-from-bottom-1");
  });

  it("slides in on a fresh navigation and not on a Back/Forward restore", () => {
    expect(bodyOf(mountLayout(() => true)).className).toContain(SLIDE);
    expect(bodyOf(mountLayout(() => false)).className).not.toContain(SLIDE);
  });

  it("slides in on a kept view's first visit, not on its keep-alive return", async () => {
    let entering = true;
    const shown = ref(true);
    const Page = defineComponent({
      name: "KeptPage",
      render: () =>
        h(OPageLayout, { title: "Page" }, () => h("div", { "data-test": "page-body-content" })),
    });
    const wrapper = mount(
      defineComponent({ render: () => h(KeepAlive, null, [shown.value ? h(Page) : h("div")]) }),
      { global: { plugins: [i18n], provide: { [PAGE_ENTRANCE_KEY]: () => entering } } },
    );
    expect(bodyOf(wrapper).className).toContain(SLIDE);

    shown.value = false;
    await nextTick();
    entering = false;
    shown.value = true;
    await nextTick();
    await nextTick();
    expect(bodyOf(wrapper).className).not.toContain(SLIDE);
    wrapper.unmount();
  });
});

describe("OPageLayout heading levels", () => {
  it("keeps one h1 when a page renders inside another page's body", () => {
    const Inner = defineComponent({
      render: () => h(OPageLayout, { title: "Inner" }, { default: () => h("div") }),
    });
    const wrapper = mount(OPageLayout, {
      props: { title: "Outer" },
      slots: { default: () => h(Inner) },
      global: { plugins: [i18n] },
    });
    expect(wrapper.findAll("h1").map((el) => el.text())).toEqual(["Outer"]);
    expect(wrapper.findAll("h2").map((el) => el.text())).toContain("Inner");
  });
});

describe("OPageLayout sidebar body", () => {
  it("lays the main section out as a bounded flex column so its content can scroll", () => {
    const wrapper = mount(OPageLayout, {
      props: { title: "Page", resizable: false },
      slots: { sidebar: "<nav />", default: '<div data-test="page-body-content" />' },
      global: { plugins: [i18n] },
    });
    const section = wrapper.find("section");

    expect(section.exists()).toBe(true);
    expect(section.classes()).toEqual(
      expect.arrayContaining([
        "flex",
        "flex-col",
        "h-full",
        "min-w-0",
        "flex-1",
        "overflow-hidden",
      ]),
    );
  });

  let mounts = 0;
  const Body = defineComponent({
    setup() {
      mounts += 1;
      return () => h("input", { "data-test": "page-body-input" });
    },
  });

  it.each([
    ["fixed-width", false],
    ["resizable", true],
  ])(
    "keeps the page's own state when the window crosses the phone width beside a %s sidebar",
    async (_kind, resizable) => {
      mounts = 0;
      const wrapper = mount(OPageLayout, {
        props: { title: "Page", resizable },
        slots: { sidebar: '<nav data-test="page-sidebar" />', default: () => h(Body) },
        global: { plugins: [i18n], stubs: { ODrawer: true } },
      });
      const input = wrapper.get<HTMLInputElement>('[data-test="page-body-input"]');
      input.element.value = "half typed";
      expect(wrapper.find('[data-test="page-sidebar"]').exists()).toBe(true);

      breakpoint.isMobile.value = true;
      await nextTick();

      expect(wrapper.find('[data-test="page-sidebar"]').exists()).toBe(false);
      expect(wrapper.find('[role="separator"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="o-page-layout-mobile-sidebar-btn"]').exists()).toBe(true);
      expect(mounts).toBe(1);
      expect(wrapper.get<HTMLInputElement>('[data-test="page-body-input"]').element.value).toBe(
        "half typed",
      );
      breakpoint.isMobile.value = false;
    },
  );

  it("keeps the page's own state when a resizable page drops its sidebar", async () => {
    mounts = 0;
    const rail = ref(true);
    const Host = defineComponent({
      render: () =>
        h(
          OPageLayout,
          { resizable: true },
          {
            default: () => h(Body),
            ...(rail.value ? { sidebar: () => h("nav", { "data-test": "page-sidebar" }) } : {}),
          },
        ),
    });
    const wrapper = mount(Host, { global: { plugins: [i18n] } });
    expect(wrapper.find('[data-test="page-sidebar"]').exists()).toBe(true);

    rail.value = false;
    await nextTick();

    expect(wrapper.find('[data-test="page-sidebar"]').exists()).toBe(false);
    expect(wrapper.find('[role="separator"]').exists()).toBe(false);
    expect(mounts).toBe(1);
  });
});
