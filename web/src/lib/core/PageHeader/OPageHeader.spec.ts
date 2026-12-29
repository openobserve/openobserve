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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { computed, defineComponent, h, ref, shallowRef, type Component } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import i18n from "@/locales";
import OPageHeader from "@/lib/core/PageHeader/OPageHeader.vue";
import { providePageHeaderStatus } from "@/lib/core/PageHeader/pageHeaderStatus";
import { raw } from "@/types/i18n";
import {
  PAGE_LAYOUT_SIDEBAR_KEY,
  type PageLayoutSidebarContext,
} from "@/lib/core/PageLayout/pageLayoutSidebar";
import OAccessHeaderChip from "@/components/access/OAccessHeaderChip.vue";
import { viewDenial } from "@/composables/useAccessStore";

const lgUp = ref(true);
const mobile = ref(false);
vi.mock("@/composables/useBreakpoint", () => ({
  default: () => ({ isMobile: computed(() => mobile.value), lgUp: computed(() => lgUp.value) }),
}));

const entries = shallowRef([viewDenial("templates", "list", ["GET /api/default/templates"])]);
vi.mock("@/composables/useAccessStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useAccessStore")>();
  return { ...actual, useAccessBoundary: () => ({ sectionEntries: entries }) };
});

const Status = defineComponent({ setup: () => () => h("button", { "data-test": "status" }) });
// The status shares the title block, so the phone floor is wider than a plain title's 6rem.
const ROW_FLOORS = ["md:max-lg:min-w-40", "max-md:min-w-40"];

let wrapper: VueWrapper | null = null;

let resizeCallbacks: ResizeObserverCallback[] = [];
class MockResizeObserver {
  constructor(cb: ResizeObserverCallback) {
    resizeCallbacks.push(cb);
  }
  observe = vi.fn();
  disconnect = vi.fn();
}

// Mounts inside a page container of `pageWidth` px when given, as OPageLayout provides one.
async function mountHeader(
  withStatus: boolean,
  desktop: boolean,
  pageWidth?: number,
  status: Component = Status,
) {
  lgUp.value = desktop;
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: { render: () => null } }],
  });
  const Host = defineComponent({
    setup() {
      providePageHeaderStatus(
        () => (withStatus ? status : null),
        () => "/",
      );
      return () => {
        const header = h(
          OPageHeader,
          { title: raw("Alerts") },
          { actions: () => h("button", "New alert") },
        );
        return pageWidth === undefined
          ? header
          : h("div", { class: "@container/page", ref: setPageWidth }, [header]);
      };
    },
  });
  const setPageWidth = (el: unknown) => {
    if (el instanceof HTMLElement)
      Object.defineProperty(el, "clientWidth", { configurable: true, value: pageWidth });
  };
  wrapper = mount(Host, { attachTo: document.body, global: { plugins: [i18n, router] } });
  await flushPromises();
}

const titleBlock = () => wrapper!.find("h1").element.closest(".flex-1")!;
// The status is one element in the title block; on one row CSS order moves it beside the actions.
const statusInTitleRow = () => {
  const status = titleBlock().querySelector('[data-test="status"]');
  return status !== null && !status.parentElement!.classList.contains("order-last");
};
const pageEl = () =>
  wrapper!.element.parentElement!.querySelector<HTMLElement>('[class~="@container/page"]')!;
async function resizePage(width: number) {
  Object.defineProperty(pageEl(), "clientWidth", { configurable: true, value: width });
  for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
  await flushPromises();
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Classes this header adds only for a status; a chipless header must render as it did before.
const STATUS_ONLY = /\border-last\b|-me-2/;

beforeEach(() => {
  resizeCallbacks = [];
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.unstubAllGlobals();
});

describe("OPageHeader with a status", () => {
  it("shows the status with the actions on desktop", async () => {
    await mountHeader(true, true);
    expect(wrapper!.findAll('[data-test="status"]')).toHaveLength(1);
    expect(statusInTitleRow()).toBe(false);
  });

  it("puts the status beside the title below lg, keeping the row's wrap floors", async () => {
    await mountHeader(true, false);
    expect(wrapper!.findAll('[data-test="status"]')).toHaveLength(1);
    expect(statusInTitleRow()).toBe(true);
    for (const floor of ROW_FLOORS) expect(titleBlock().className).toContain(floor);
    expect(wrapper!.html()).not.toContain("md:max-lg:min-w-32");
  });

  it("puts the status beside the title when a narrow page container wraps the row on a wide viewport", async () => {
    await mountHeader(true, true, 700);
    expect(wrapper!.findAll('[data-test="status"]')).toHaveLength(1);
    expect(statusInTitleRow()).toBe(true);
    // The container floor is what makes the actions wrap instead of the title collapsing under the status.
    expect(titleBlock().className).toContain("md:@max-4xl/page:min-w-40");
  });

  it("moves the status back to the actions once the page container widens", async () => {
    await mountHeader(true, true, 700);
    const page = wrapper!.element.parentElement!.querySelector<HTMLElement>(
      '[class~="@container/page"]',
    )!;
    Object.defineProperty(page, "clientWidth", { configurable: true, value: 1200 });
    for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
    await flushPromises();
    expect(wrapper!.findAll('[data-test="status"]')).toHaveLength(1);
    expect(statusInTitleRow()).toBe(false);
  });

  it("keeps the status with the actions in a wide page container", async () => {
    await mountHeader(true, true, 1200);
    expect(statusInTitleRow()).toBe(false);
  });

  /// L2: a header whose trail competes for the row can keep the title readable at every width.
  it("floors the title at every width when asked", async () => {
    const header = mount(OPageHeader, {
      props: { title: raw("A long page title"), titleMinWidth: true },
      global: { plugins: [i18n, createRouter({ history: createMemoryHistory(), routes: [] })] },
    });
    expect(header.find("h1").element.closest(".flex-col")!.className).toContain("min-w-40");
    header.unmount();
  });

  it("keeps a short fixed title whole with content, so the trail shrinks instead", () => {
    const header = mount(OPageHeader, {
      props: { title: raw("Session detail"), titleMinWidth: "content" },
      global: { plugins: [i18n, createRouter({ history: createMemoryHistory(), routes: [] })] },
    });
    const className = header.find("h1").element.closest(".flex-col")!.className;
    expect(className).toContain("shrink-0");
    expect(className).not.toContain("min-w-40");
    header.unmount();
  });

  const trailBlock = (props: Record<string, unknown>) => {
    const header = mount(OPageHeader, {
      props: { title: raw("Session detail"), titleMinWidth: true, ...props },
      slots: { "title-trail": "<span data-test='trail'>id</span>" },
      global: { plugins: [i18n, createRouter({ history: createMemoryHistory(), routes: [] })] },
    });
    const className = header.find('[data-test="trail"]').element.parentElement!.className;
    header.unmount();
    return className;
  };

  it("gives the title and its trail 24rem in a wrapping row when asked, so the actions wrap below", () => {
    const className = trailBlock({ trailMinWidth: true });
    expect(className).toContain("md:@max-4xl/page:min-w-96");
    expect(className).toContain("md:max-lg:min-w-96");
    expect(className).not.toContain("md:@max-4xl/page:min-w-40");
  });

  it("gives the trail its own line under the title in a wrapping row when asked", () => {
    const className = trailBlock({ trailBelow: true });
    expect(className).toContain("max-lg:basis-full");
    expect(className).toContain("@max-4xl/page:basis-full");
    expect(trailBlock({})).not.toContain("max-lg:basis-full");
  });

  it("folds the secondary actions on a narrow page only when asked, and on every phone", async () => {
    const header = (props: Record<string, unknown>) =>
      mount(OPageHeader, {
        props: { title: raw("Models"), ...props },
        slots: { "actions-overflow": "<button data-test='extra'>Sync</button>" },
        global: { plugins: [i18n, createRouter({ history: createMemoryHistory(), routes: [] })] },
      });
    const folded = (w: VueWrapper) => w.find('[data-test="app-page-header-more-btn"]').exists();
    mobile.value = false;
    lgUp.value = false;
    const asked = header({ foldNarrow: true });
    const plain = header({});
    expect(folded(asked)).toBe(true);
    expect(folded(plain)).toBe(false);
    lgUp.value = true;
    await flushPromises();
    expect(folded(asked)).toBe(false);
    expect(asked.find('[data-test="extra"]').exists()).toBe(true);
    mobile.value = true;
    await flushPromises();
    expect(folded(plain)).toBe(true);
    asked.unmount();
    plain.unmount();
    mobile.value = false;
  });

  it("puts the actions on their own line below xl only when asked", () => {
    const header = (props: Record<string, unknown>) =>
      mount(OPageHeader, {
        props: { title: raw("Trace"), ...props },
        slots: { actions: "<button data-test='act'>Go</button>" },
        global: { plugins: [i18n, createRouter({ history: createMemoryHistory(), routes: [] })] },
      });
    const wrapped = header({ wrapBelowXl: true });
    expect(wrapped.find("header").classes()).toContain("max-xl:flex-wrap");
    expect(wrapped.find("h1").element.closest(".flex-1")!.className).toContain("max-xl:basis-full");
    wrapped.unmount();
    const plain = header({});
    expect(plain.html()).not.toContain("max-xl:");
    plain.unmount();
  });

  it("puts the trail on the title's own line, above the subtitle, only when asked", () => {
    const header = (props: Record<string, unknown>) =>
      mount(OPageHeader, {
        props: { title: raw("Incident"), subtitle: raw("Open"), ...props },
        slots: { "title-trail": "<span data-test='trail'>P1</span>" },
        global: { plugins: [i18n, createRouter({ history: createMemoryHistory(), routes: [] })] },
      });
    const inTitle = header({ trailInTitle: true });
    expect(inTitle.findAll('[data-test="trail"]')).toHaveLength(1);
    expect(inTitle.find('[data-test="trail"]').element.parentElement).toBe(
      inTitle.find("h1").element.parentElement,
    );
    inTitle.unmount();
    const beside = header({});
    expect(beside.findAll('[data-test="trail"]')).toHaveLength(1);
    expect(beside.find('[data-test="trail"]').element.parentElement).not.toBe(
      beside.find("h1").element.parentElement,
    );
    beside.unmount();
  });

  it("grows with a wrapping subtitle only when the trail is in the title", () => {
    const header = (props: Record<string, unknown>) =>
      mount(OPageHeader, {
        props: { title: raw("Incident"), ...props },
        slots: { subtitle: "<span data-test='facts'>Cluster prod</span>" },
        global: { plugins: [i18n, createRouter({ history: createMemoryHistory(), routes: [] })] },
      });
    const lines = (w: ReturnType<typeof header>) =>
      w.find('[data-test="facts"]').element.parentElement!.classList;
    const inTitle = header({ trailInTitle: true });
    expect(inTitle.find("header").classes()).toContain("min-h-15");
    expect(inTitle.find("header").classes()).not.toContain("h-15");
    expect([...lines(inTitle)]).toContain("min-h-5");
    expect([...lines(inTitle)]).not.toContain("h-5");
    inTitle.unmount();
    const plain = header({});
    expect(plain.find("header").classes()).toContain("h-15");
    expect([...lines(plain)]).toContain("h-5");
    plain.unmount();
  });

  it("keeps a floored title's 10rem row floor unless the trail floor is asked for", () => {
    const className = trailBlock({});
    expect(className).toContain("md:@max-4xl/page:min-w-40");
    expect(className).not.toContain("min-w-96");
  });

  it("keeps the title's own floor when no status is shown", async () => {
    await mountHeader(false, false);
    expect(wrapper!.html()).toContain("md:max-lg:min-w-32");
  });

  it("floors a chipless title in a narrow page container, with no status class", async () => {
    await mountHeader(false, true, 700);
    expect(wrapper!.html()).not.toMatch(STATUS_ONLY);
    expect(titleBlock().className).toContain("md:@max-4xl/page:min-w-40");
  });
});

describe("OPageHeader with the access chip", () => {
  const chip = () => document.querySelector<HTMLElement>('[data-test="access-header-chip"]')!;
  const card = () => document.querySelector('[data-test="access-header-popover"]');
  const announcer = () =>
    document.querySelector<HTMLElement>('[data-test="access-header-chip-announcer"]')!;

  it("sizes the chip by the row's wrap, not the viewport", async () => {
    await mountHeader(true, true, 700, OAccessHeaderChip);
    expect(chip().className).toContain("h-6");
    expect(chip().textContent).not.toContain("Access denied");
    await resizePage(1200);
    expect(chip().className).not.toContain("h-6");
    expect(chip().textContent).toContain("Access denied");
  });

  it("moves one chip when the row's wrap flips, keeping its card open and its announcement", async () => {
    await mountHeader(true, true, 1200, OAccessHeaderChip);
    await wait(400);
    const before = { chip: chip(), announcer: announcer(), text: announcer().textContent };
    chip().click();
    await flushPromises();
    expect(card()).not.toBeNull();
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    observer.observe(announcer(), { childList: true, characterData: true, subtree: true });
    await resizePage(700);
    await wait(400);
    observer.disconnect();
    expect(titleBlock().contains(chip())).toBe(true);
    expect(chip()).toBe(before.chip);
    expect(announcer()).toBe(before.announcer);
    expect(announcer().textContent).toBe(before.text);
    expect(changes).toHaveLength(0);
    expect(card()).not.toBeNull();
  });
});

describe("OPageHeader phone sidebar triggers", () => {
  afterEach(() => {
    mobile.value = false;
  });

  const sidebar = (nav: boolean, parent: PageLayoutSidebarContext | null = null) => ({
    owner: ref<symbol | null>(null),
    open: vi.fn(),
    nav,
    parent,
  });

  const mountInside = (context: PageLayoutSidebarContext) =>
    mount(OPageHeader, {
      props: { title: raw("Prompts") },
      global: { plugins: [i18n], provide: { [PAGE_LAYOUT_SIDEBAR_KEY]: context } },
    });

  it("opens a module nav from a chevron beside the title, with no hamburger", async () => {
    mobile.value = true;
    const nav = sidebar(true);
    const w = mountInside(nav);
    await flushPromises();

    expect(w.find('[data-test="o-page-layout-mobile-sidebar-btn"]').exists()).toBe(false);
    await w.find('[data-test="o-page-layout-mobile-nav-btn"]').trigger("click");
    expect(nav.open).toHaveBeenCalled();
    w.unmount();
  });

  it("claims every sidebar up the chain, giving the page panel the hamburger and the module nav the chevron", async () => {
    mobile.value = true;
    const nav = sidebar(true);
    const panel = sidebar(false, nav);
    const w = mountInside(panel);
    await flushPromises();

    const hamburger = w.find('[data-test="o-page-layout-mobile-sidebar-btn"]');
    const chevron = w.find('[data-test="o-page-layout-mobile-nav-btn"]');
    expect(hamburger.attributes("aria-label")).toBe("Side panel");
    expect(chevron.attributes("aria-label")).toBe("Show sections");
    await hamburger.trigger("click");
    await chevron.trigger("click");
    expect(panel.open).toHaveBeenCalledTimes(1);
    expect(nav.open).toHaveBeenCalledTimes(1);

    w.unmount();
    expect(nav.owner.value).toBeNull();
    expect(panel.owner.value).toBeNull();
  });

  it("shows neither trigger above the phone breakpoint", async () => {
    const w = mountInside(sidebar(false, sidebar(true)));
    await flushPromises();

    expect(w.find('[data-test="o-page-layout-mobile-sidebar-btn"]').exists()).toBe(false);
    expect(w.find('[data-test="o-page-layout-mobile-nav-btn"]').exists()).toBe(false);
    w.unmount();
  });
});
