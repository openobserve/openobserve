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

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi, type Mock } from "vitest";
import { defineComponent, h, KeepAlive, ref, type Ref } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createRouter, createWebHistory, type Router } from "vue-router";
import { createStore } from "vuex";

// JSDOM has no layout, so the real virtualizer renders no rows; render them all.
vi.mock("@tanstack/vue-virtual", async () => {
  const { computed, unref } = await import("vue");
  return {
    useVirtualizer: (options: any) =>
      computed(() => {
        const count = unref(options).count;
        return {
          getVirtualItems: () =>
            Array.from({ length: count }, (_, index) => ({
              index,
              key: index,
              start: index * 28,
              size: 28,
              end: (index + 1) * 28,
              lane: 0,
            })),
          getTotalSize: () => count * 28,
          scrollToIndex: () => {},
          measureElement: () => {},
        };
      }),
  };
});
vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { search: vi.fn() } });
});
vi.mock("@/services/rumProductAnalytics", async () => ({
  default: (await import("@/utils/rum/__fixtures__/namedEventsApiMock")).rumPaApiMock.service,
}));
const toastSpy = vi.hoisted(() => vi.fn());
const confirmSpy = vi.hoisted(() => vi.fn(async (_o: Record<string, unknown>) => true));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({ confirm: confirmSpy }),
}));
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>();
  return {
    ...mod,
    toast: (...a: Parameters<typeof mod.toast>) => {
      toastSpy(...a);
      return mod.toast(...a);
    },
  };
});

import searchService from "@/services/search";
import analytics from "@/services/product_analytics";
import { resetNamedEvents } from "@/composables/rum/useNamedEvents";
import { resetFunnelDraft } from "@/composables/rum/useFunnelDraft";
import useSavedFunnels, { resetSavedFunnels } from "@/composables/rum/useSavedFunnels";
import { rumPaApiMock as api } from "@/utils/rum/__fixtures__/namedEventsApiMock";
import usePerformance from "@/composables/rum/usePerformance";
import useProductAnalytics, { resetProductAnalytics } from "@/composables/rum/useProductAnalytics";
import AnalyticsFunnels from "./AnalyticsFunnels.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import i18n from "@/locales";
import { assertJoinFree } from "@/utils/rum/productAnalyticsQueries";
import { decodeDef, encodeDef } from "@/utils/rum/productAnalyticsModel";
import { formatWindow } from "@/utils/rum/funnelCompare";
import { alertCreationDialog } from "@/composables/alerts/useAlertCreation";

type Hit = Record<string, unknown>;
type Route = [RegExp, Hit[] | ((sql: string) => Hit[] | Promise<Hit[]>)];

const SUMMARY: Hit = {
  sessions: 500,
  prev_sessions: 400,
  views: 900,
  va_rows: 1000,
  synthetic_sessions: 0,
  data_through_us: 1790000000000000,
  usr_email__values: 50,
  usr_email__sessions: 300,
};

const funnelHit = (sql: string): Hit[] => {
  const n = (sql.match(/AS m\d+/g) ?? []).length;
  const counts = [200, 80, 40, 10].slice(0, n);
  const hit: Hit = {};
  counts.forEach((c, i) => {
    hit[`c${i + 1}`] = c;
    hit[`seen${i + 1}`] = c * 2;
    if (i > 0) {
      hit[`med${i + 1}`] = 12000 * (i + 1);
      hit[`p90_${i + 1}`] = 60000 * (i + 1);
    }
  });
  if (sql.includes("left_out")) Object.assign(hit, { s1_sessions: 230, left_out: 30 });
  return [hit];
};

let routes: Route[] = [];
const respond = () =>
  vi.mocked(searchService.search).mockImplementation((async (args: {
    query: { query: { sql: string } };
  }) => {
    const sql = args.query.query.sql;
    const hit = routes.find(([re]) => re.test(sql));
    if (!hit) return { data: { hits: [] } };
    const v = hit[1];
    return { data: { hits: typeof v === "function" ? await v(sql) : v } };
  }) as never);

const baseRoutes = (): Route[] => [
  [/AS app, COUNT/, [{ app: "web", sessions: 500 }]],
  [/va_rows/, [SUMMARY]],
  [/total_s/, [{ u: "a", s: 10, total_s: 300, n_values: 50 }]],
  [
    /entry_sessions/,
    [
      {
        k: "/web/login",
        entry_sessions: 90,
        prev_entry_sessions: 1,
        exit_sessions: 1,
        prev_exit_sessions: 1,
        rank_key: 93,
      },
      {
        k: "/web",
        entry_sessions: 50,
        prev_entry_sessions: 1,
        exit_sessions: 1,
        prev_exit_sessions: 1,
        rank_key: 53,
      },
    ],
  ],
  [
    /nu0 AS/,
    [
      { is_next: 1, kind: "c", k: "save-btn", units: 41 },
      { is_next: 1, kind: "p", k: "/web/dashboards", units: 38 },
    ],
  ],
  [
    /SELECT dim, /,
    [
      { dim: "Chrome", c1: 150, c2: 60 },
      { dim: "Firefox", c1: 50, c2: 20 },
    ],
  ],
  [/FROM ps LIMIT 1|FROM pu LIMIT 1/, funnelHit],
];

const sqls = () =>
  vi.mocked(searchService.search).mock.calls.map((c) => c[0].query.query.sql as string);
const funnelSqls = () => sqls().filter((s) => /FROM (ps|pu) LIMIT 1|SELECT dim, /.test(s));
const settle = async () => {
  await new Promise((r) => setTimeout(r, 350));
  await flushPromises();
  await flushPromises();
};

const store = createStore({
  state: {
    selectedOrganization: { identifier: "org1" },
    zoConfig: { sql_base64_enabled: false },
    timezone: "UTC",
    theme: "light",
  },
});

describe("AnalyticsFunnels", () => {
  let router: Router;
  let wrapper: VueWrapper | null = null;

  const mountFunnels = async (query: Record<string, string> = {}, shown?: Ref<boolean>) => {
    router = createRouter({
      history: createWebHistory(),
      routes: [
        { path: "/f", name: "productAnalyticsFunnels", component: { template: "<div />" } },
        { path: "/fb", name: "productAnalyticsFunnelBuilder", component: { template: "<div />" } },
        { path: "/r", name: "productAnalyticsRetention", component: { template: "<div />" } },
        { path: "/p", name: "productAnalyticsPaths", component: { template: "<div />" } },
      ],
    });
    await router.push({ path: "/fb", query: { app: "web", period: "7d", ...query } });
    useProductAnalytics().initFromRoute(router.currentRoute.value.query);
    const host = shown
      ? defineComponent({
          setup: () => () => h(KeepAlive, null, shown.value ? [h(AnalyticsFunnels)] : []),
        })
      : AnalyticsFunnels;
    wrapper = mount(host, {
      global: {
        plugins: [router, store],
        stubs: {
          DropoffDrawer: {
            name: "DropoffDrawer",
            props: ["open", "cohort", "sampled", "expectedDropped", "events"],
            emits: ["paths", "update:open"],
            template: "<div data-test='dropoff-stub' />",
          },
          AddToDashboard: {
            name: "AddToDashboard",
            props: ["open", "panels", "dashboardPanelData", "notice"],
            template: "<div data-test='add-to-dashboard-stub' />",
          },
          VueDraggableNext: {
            name: "VueDraggableNext",
            props: ["modelValue"],
            emits: ["update:modelValue"],
            template: "<div><slot /></div>",
          },
          ODropdown: { template: '<div><slot name="trigger" /><slot /></div>' },
          ODropdownSub: { template: '<div><slot name="trigger" /><slot /></div>' },
          OPopover: {
            props: ["open"],
            emits: ["update:open"],
            data: () => ({ inner: false }),
            computed: {
              shown(this: { open?: boolean; inner: boolean }) {
                return this.open ?? this.inner;
              },
            },
            methods: {
              flip(this: {
                shown: boolean;
                inner: boolean;
                $emit: (e: string, v: boolean) => void;
              }) {
                this.inner = !this.shown;
                this.$emit("update:open", this.inner);
              },
            },
            template:
              '<div><div @click="flip"><slot name="trigger" /></div><slot v-if="shown" /></div>',
          },
          ODropdownItem: {
            emits: ["select"],
            template: "<button @click=\"$emit('select')\"><slot /></button>",
          },
        },
      },
      attachTo: document.body,
    });
    await settle();
  };

  const setSteps = async (steps: string[][]) => {
    const pa = useProductAnalytics();
    pa.funnel.value = {
      steps: steps.map(([kind, key]) => ({ kind: kind as "p" | "c", key })),
      unit: "sessions",
      window: "session",
      breakdown: null,
    };
    await settle();
  };

  const text = (dt: string) => wrapper!.find(`[data-test="${dt}"]`).text();

  // A searchable OSelect's popover trigger replaces our id, so its label points at nothing.
  const expectLabelFocusesSelect = (dt: string, label: string) => {
    const select = wrapper!.findComponent(`[data-test="${dt}"]`);
    expect(select.props("searchable")).toBe(false);
    const id = select.props("id") as string;
    const labelEl = document.querySelector<HTMLLabelElement>(`label[for="${id}"]`);
    expect(labelEl?.textContent?.trim()).toBe(label);
    const trigger = select.find(`[data-test="${dt}-trigger"]`).element;
    expect(document.getElementById(id)).toBe(trigger);
    labelEl!.click();
    expect(document.activeElement).toBe(trigger);
  };

  // Suggestions and the step picker render only once the toolbar Add step has been clicked.
  const openAddStep = async () => {
    if (wrapper!.find('[data-test="rum-analytics-funnel-add-step"]').exists()) return;
    await wrapper!.find('[data-test="rum-analytics-funnel-add-step-btn"]').trigger("click");
    await settle();
  };

  const dragSteps = async (order: number[]) => {
    const steps = useProductAnalytics().funnel.value.steps;
    wrapper!.findComponent({ name: "VueDraggableNext" }).vm.$emit(
      "update:modelValue",
      order.map((i) => steps[i]),
    );
    await settle();
  };

  beforeEach(() => {
    resetProductAnalytics();
    resetNamedEvents();
    resetSavedFunnels();
    resetFunnelDraft();
    api.reset();
    toastSpy.mockClear();
    confirmSpy.mockReset().mockResolvedValue(true);
    window.localStorage.clear();
    vi.mocked(searchService.search).mockReset();
    const { performanceState } = usePerformance();
    performanceState.data.streams._rumdata = {
      name: "_rumdata",
      schema: { usr_email: { name: "usr_email" }, user_agent_user_agent_family: { name: "b" } },
    };
    routes = baseRoutes();
    respond();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = "";
  });

  it("a cold tab offers the top entry pages and starts a funnel in one click (AC-58)", async () => {
    await mountFunnels();
    expect(text("rum-analytics-funnel-entry-start-0")).toContain("/web/login");
    await wrapper!.find('[data-test="rum-analytics-funnel-entry-start-0"]').trigger("click");
    await settle();
    await openAddStep();
    await settle();
    expect(useProductAnalytics().funnel.value.steps).toEqual([{ kind: "p", key: "/web/login" }]);
    expect(wrapper!.find('[data-test="rum-analytics-funnel-suggestion-0"]').exists()).toBe(true);
  });

  it("Build funnel then two suggestions computes a 3-step funnel with no typing (AC-10)", async () => {
    await mountFunnels();
    await setSteps([["p", "/web/logs"]]);
    await openAddStep();
    expect(text("rum-analytics-funnel-suggestion-0")).toContain("save-btn");
    expect(text("rum-analytics-funnel-suggestion-0")).toContain("41");
    await wrapper!.find('[data-test="rum-analytics-funnel-suggestion-0"]').trigger("click");
    await settle();
    await openAddStep();
    await wrapper!.find('[data-test="rum-analytics-funnel-suggestion-1"]').trigger("click");
    await settle();
    expect(useProductAnalytics().funnel.value.steps.map((s) => s.key)).toEqual([
      "/web/logs",
      "save-btn",
      "/web/dashboards",
    ]);
    expect(text("rum-analytics-funnel-step-2-count")).toBe("40");
  });

  it("each step shows count, share of step 1, share of previous and the drop-off (AC-11)", async () => {
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
      ["p", "/c"],
    ]);
    expect(text("rum-analytics-funnel-step-0-count")).toBe("200");
    expect(text("rum-analytics-funnel-step-1-count")).toBe("80");
    expect(text("rum-analytics-funnel-step-1")).toContain("40.0%");
    expect(text("rum-analytics-funnel-step-2")).toContain("50.0%");
    expect(text("rum-analytics-funnel-dropoff-0")).toContain("120");
    expect(text("rum-analytics-funnel-overall")).toContain("20.0%");
    const header = wrapper!.find('[data-test="rum-analytics-funnel-steps-header"]');
    expect(header.findAll("[data-test^=rum-analytics-funnel-col-]").map((c) => c.text())).toEqual([
      "Step",
      "Sessions",
      "Conversion from previous step",
      "Time from step 1",
      "Conversion from step 1",
    ]);
    expect(header.text()).not.toContain("Reached, as share of step 1");
    expect(
      wrapper!
        .find('[data-test="rum-analytics-funnel-col-step"] [aria-label]')
        .attributes("aria-label"),
    ).toBe("In order (other events allowed between)");
    expect(
      wrapper!
        .find('[data-test="rum-analytics-funnel-col-unit"] [aria-label]')
        .attributes("aria-label"),
    ).toBe("Sessions that reached this step");
    expect(
      wrapper!
        .find('[data-test="rum-analytics-funnel-col-of-previous"] [aria-label]')
        .attributes("aria-label"),
    ).toBe("Share of the step above that reached this step");
  });

  it("computes with one join-free search scoped to the app (AC-12, AC-14)", async () => {
    await mountFunnels();
    await setSteps([
      ["p", "/it's"],
      ["c", "b"],
    ]);
    const last = funnelSqls().at(-1)!;
    expect(() => assertJoinFree(last)).not.toThrow();
    expect(last).toContain("application_id = 'web'");
    expect(last).toContain("'/it''s'");
  });

  it("reorders and removes steps and recomputes without a Run button (AC-13)", async () => {
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
      ["p", "/c"],
    ]);
    const before = funnelSqls().length;
    await dragSteps([0, 2, 1]);
    expect(useProductAnalytics().funnel.value.steps.map((s) => s.key)).toEqual(["/a", "/c", "b"]);
    await wrapper!.find('[data-test="rum-analytics-funnel-step-0-remove"]').trigger("click");
    await settle();
    expect(useProductAnalytics().funnel.value.steps.map((s) => s.key)).toEqual(["/c", "b"]);
    expect(funnelSqls().length).toBe(before + 2);
  });

  it("Users is offered with an identity and states the left-out step-1 sessions (AC-15)", async () => {
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    await wrapper!.find('[data-test="rum-analytics-funnel-count-by-users"]').trigger("click");
    await settle();
    expect(funnelSqls().at(-1)).toContain("left_out");
    expect(text("rum-analytics-funnel-left-out")).toContain("30");
    expect(text("rum-analytics-funnel-left-out")).toContain("230");
    expect(wrapper!.find('[data-test="rum-analytics-funnel-window-select"]').exists()).toBe(true);
  });

  it("without an identity Users is disabled and a hint opens the retention unlock (AC-15, AC-30)", async () => {
    routes = baseRoutes().map(([re, v]) =>
      String(re) === String(/total_s/)
        ? [re, [{ u: "guest", s: 300, total_s: 300, n_values: 1 }]]
        : [re, v],
    ) as Route[];
    respond();
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    expect(
      wrapper!.find('[data-test="rum-analytics-funnel-count-by-users"]').attributes("disabled"),
    ).toBeDefined();
    expect(wrapper!.find('[data-test="rum-analytics-funnel-window-fixed"]').exists()).toBe(false);
    expect(wrapper!.find('[data-test="rum-analytics-funnel-window-select"]').exists()).toBe(false);
    await wrapper!.find('[data-test="rum-analytics-funnel-identity-hint-link"]').trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.name).toBe("productAnalyticsRetention");
  });

  const withIdentity = (summary: Hit, tops: Hit[]) => {
    routes = baseRoutes().map(([re, v]) => {
      if (String(re) === String(/va_rows/)) return [re, [{ ...SUMMARY, ...summary }]];
      if (String(re) === String(/total_s/)) return [re, tops];
      return [re, v];
    }) as Route[];
    respond();
  };
  const usersButton = () => wrapper!.find('[data-test="rum-analytics-funnel-count-by-users"]');
  const usersItem = () =>
    wrapper!.findAllComponents(OToggleGroupItem).find((c) => c.props("value") === "users");

  it("a partial identity labels Users with its coverage, keeps Sessions the default, and counts identified users (scope addition 6)", async () => {
    withIdentity({ sessions: 6400, usr_email__values: 174, usr_email__sessions: 6100 }, [
      { u: "synthetic-bot@synthetic.test", s: 5300, total_s: 6100, n_values: 174 },
      { u: "a@synthetic.test", s: 40, total_s: 6100, n_values: 174 },
    ]);
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    expect(useProductAnalytics().funnel.value.unit).toBe("sessions");
    const item = usersItem()!;
    expect(item.text()).toBe("Identified users (12.5% of sessions)");
    expect(usersButton().attributes("disabled")).toBeUndefined();
    expect(String(item.props("tooltip"))).toContain("Identified users (12.5% of sessions)");
    await wrapper!.find('[data-test="rum-analytics-funnel-count-by-users"]').trigger("click");
    await settle();
    expect(text("rum-analytics-funnel-left-out")).toContain("identified users");
    expect(wrapper!.find('[data-test="rum-analytics-funnel"]').text()).toContain(
      "Identified users",
    );
  });

  it("a constant usr_email says it is a placeholder, with its share and never its value (scope addition 6)", async () => {
    withIdentity({ sessions: 500, usr_email__values: 1, usr_email__sessions: 499 }, [
      { u: "placeholder@synthetic.test", s: 499, total_s: 499, n_values: 1 },
    ]);
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    const item = usersItem()!;
    expect(usersButton().attributes("disabled")).toBeDefined();
    const tip = String(item.props("tooltip"));
    expect(tip).toMatch(/placeholder/i);
    expect(tip).toContain("99.8%");
    expect(tip).toContain("usr_email");
    expect(tip).not.toContain("placeholder@synthetic.test");
    expect(tip).not.toContain("Set one up from Retention");
    const hint = text("rum-analytics-funnel-identity-hint");
    expect(hint).toMatch(/placeholder or a constant setUser call/);
    expect(hint).toContain("99.8%");
    expect(wrapper!.html()).not.toContain("placeholder@synthetic.test");
  });

  it("an anonymous id labels the unit Visitors (scope addition 6)", async () => {
    const { performanceState } = usePerformance();
    performanceState.data.streams._rumdata = {
      name: "_rumdata",
      schema: { usr_anonymous_id: { name: "usr_anonymous_id" } },
    };
    withIdentity({ usr_anonymous_id__values: 400, usr_anonymous_id__sessions: 450 }, [
      { u: "anon-1", s: 3, total_s: 450, n_values: 400 },
    ]);
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    expect(usersItem()!.text()).toBe("Visitors");
  });

  it("keeps the funnel in the URL and lists it under Recent after a reload (AC-20)", async () => {
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    expect(decodeDef(router.currentRoute.value.query.funnel as string)).toEqual({
      s: [
        ["p", "/a"],
        ["c", "b"],
      ],
      u: "sessions",
      w: "session",
    });
    wrapper!.unmount();
    resetProductAnalytics();
    await mountFunnels();
    expect(text("rum-analytics-funnel-recent-0")).toContain("/a");
    await wrapper!.find('[data-test="rum-analytics-funnel-recent-0"]').trigger("click");
    await settle();
    expect(useProductAnalytics().funnel.value.steps).toHaveLength(2);
  });

  it("picking a Recent funnel while a saved one is open starts an unsaved funnel instead of editing it", async () => {
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    const row = api.seedFunnel("web", "Signup", {
      s: [
        ["p", "/web/login"],
        ["p", "/web"],
      ],
      u: "sessions",
      w: "session",
    });
    await useSavedFunnels().load("org1", "web", true);
    const pa = useProductAnalytics();
    pa.openSavedFunnel(useSavedFunnels().funnels.value.find((f) => f.id === row.id)!);
    await settle();
    const mine = wrapper!
      .findAll('[data-test^="rum-analytics-funnel-recent-menu-"]')
      .find((b) => b.text().includes("/a"));
    await mine!.trigger("click");
    await settle();
    expect(pa.openedFunnel.value).toBeNull();
    expect(pa.funnel.value.steps.map((x) => x.key)).toEqual(["/a", "b"]);
    expect(text("rum-analytics-funnel-saved-name")).toBe("Unsaved funnel");
  });

  it("an empty step 1 names the step and range with a widen action (AC-21)", async () => {
    routes = [[/FROM ps LIMIT 1/, [{ c1: 0, c2: 0, seen1: 0, seen2: 0 }]], ...baseRoutes()];
    respond();
    await mountFunnels();
    await setSteps([
      ["p", "/nowhere"],
      ["c", "b"],
    ]);
    expect(text("rum-analytics-funnel-step1-empty")).toContain("/nowhere");
    await wrapper!.find('[data-test="rum-analytics-funnel-widen-range-btn"]').trigger("click");
    await flushPromises();
    expect(useProductAnalytics().state.datetime.relativeTimePeriod).toBe("30d");
  });

  it("an empty step 1 offers no widen action once the range is already 30 days (#3268)", async () => {
    routes = [[/FROM ps LIMIT 1/, [{ c1: 0, c2: 0, seen1: 0, seen2: 0 }]], ...baseRoutes()];
    respond();
    await mountFunnels();
    useProductAnalytics().setScope({
      datetime: { valueType: "relative", relativeTimePeriod: "30d", startTime: 0, endTime: 0 },
    });
    await setSteps([
      ["p", "/nowhere"],
      ["c", "b"],
    ]);
    expect(text("rum-analytics-funnel-step1-empty")).toContain("/nowhere");
    expect(wrapper!.find('[data-test="rum-analytics-funnel-widen-range-btn"]').exists()).toBe(
      false,
    );
  });

  it("tags a step never seen in range while the funnel still computes (AC-21)", async () => {
    routes = [[/FROM ps LIMIT 1/, [{ c1: 100, c2: 0, seen1: 150, seen2: 0 }]], ...baseRoutes()];
    respond();
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "missing"],
    ]);
    expect(wrapper!.find('[data-test="rum-analytics-funnel-step-1-not-seen"]').exists()).toBe(true);
    expect(text("rum-analytics-funnel-step-0-count")).toBe("100");
  });

  it("shows median and p90 time from step 1 and the overall time to convert (AC-46)", async () => {
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
      ["p", "/c"],
    ]);
    expect(text("rum-analytics-funnel-step-0-time")).toBe("—");
    expect(text("rum-analytics-funnel-step-1-time")).toContain("24 s");
    expect(text("rum-analytics-funnel-step-1-time")).toContain("2.0 min");
    expect(text("rum-analytics-funnel-overall-median")).toBe("median 36 s to convert");
    expect(text("rum-analytics-funnel-overall-p90")).toBe("p90 3.0 min");
  });

  it("splits by a breakdown dimension into rows summing to the total and keeps it in the URL (AC-47)", async () => {
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    useProductAnalytics().funnel.value = {
      ...useProductAnalytics().funnel.value,
      breakdown: "browser",
    };
    await settle();
    expect(funnelSqls().at(-1)).toMatch(/^WITH/);
    expect(funnelSqls().at(-1)).toContain("SELECT dim, ");
    expect(text("rum-analytics-funnel-breakdown-row-0")).toContain("Chrome");
    expect(text("rum-analytics-funnel-breakdown")).toContain("200");
    expect(funnelSqls().at(-1)).toContain("AS mt1");
    expect(wrapper!.text()).not.toContain("Time to convert is shown");
    expect(wrapper!.find('[data-test="rum-analytics-funnel-breakdown-summary"]').exists()).toBe(
      false,
    );
    expect(wrapper!.find('[data-test="rum-analytics-funnel-step-1-time"]').exists()).toBe(false);
    expect((decodeDef(router.currentRoute.value.query.funnel as string) as { b: string }).b).toBe(
      "browser",
    );
  });

  it("says when a linked attribute breakdown names a field this app's data lacks", async () => {
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    useProductAnalytics().funnel.value = {
      ...useProductAnalytics().funnel.value,
      breakdown: { f: "context_missing" },
    };
    await settle();
    expect(text("rum-analytics-funnel-breakdown-start")).toBe(
      "context_missing is not a field in this app's data, so all sessions read as not set.",
    );
    expect((decodeDef(router.currentRoute.value.query.funnel as string) as { b: string }).b).toBe(
      "context_missing",
    );
    useProductAnalytics().funnelView.value = "trend";
    await settle();
    expect(text("rum-analytics-funnel-breakdown-start")).toBe(
      "context_missing is not a field in this app's data, so all sessions read as not set.",
    );
  });

  it("a drop-off opens the drawer for that step in one click and See paths hands over the cohort (AC-16, AC-25)", async () => {
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
      ["p", "/c"],
    ]);
    const trigger = wrapper!
      .findAllComponents(OButton)
      .find((b) => b.attributes("data-test") === "rum-analytics-funnel-dropoff-1")!;
    expect(trigger.props("variant")).toBe("ghost-primary");
    expect(trigger.props("size")).toBe("xs");
    expect(trigger.props("iconRight")).toBe("chevron-right");
    expect(trigger.attributes("aria-haspopup")).toBe("dialog");
    expect(trigger.text()).toMatch(/^40 dropped \(\d+\.\d%\)$/);
    expect(trigger.attributes("aria-label")).toBe(
      `${trigger.text()} after step 2, see why in a side panel`,
    );
    expect(trigger.text()).not.toContain("Why?");
    expect(trigger.findComponent(OTooltip).props("content")).toBe("See why they dropped");
    await wrapper!.find('[data-test="rum-analytics-funnel-dropoff-1"]').trigger("click");
    await flushPromises();
    const drawer = wrapper!.findComponent({ name: "DropoffDrawer" });
    expect(drawer.props("cohort")).toMatchObject({ stepIndex: 2, side: "dropped" });
    expect(drawer.props("expectedDropped")).toBe(40);
    expect(analytics.track).toHaveBeenCalledWith("rum_funnel_dropoff_opened", { step: 2 });
    drawer.vm.$emit("paths", drawer.props("cohort"));
    await flushPromises();
    expect(router.currentRoute.value.name).toBe("productAnalyticsPaths");
    expect(useProductAnalytics().paths.value.cohort?.stepIndex).toBe(2);
    expect(analytics.track).toHaveBeenCalledWith("rum_funnel_cohort_paths_opened");
  });

  it("See paths of dropped sessions stores the open saved funnel's name on the cohort", async () => {
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
      ["p", "/c"],
    ]);
    const pa = useProductAnalytics();
    pa.openSavedFunnel(
      {
        id: "Checkout0000000000000000001",
        app: "web",
        name: "Checkout drop-off",
        def: pa.funnel.value,
        sql: "SELECT 1",
        eventIds: [],
        version: 1,
        createdBy: "a@x.com",
        createdAt: 1,
        updatedBy: "a@x.com",
        updatedAt: 1,
      },
      true,
    );
    await flushPromises();
    await wrapper!.find('[data-test="rum-analytics-funnel-dropoff-1"]').trigger("click");
    await flushPromises();
    const drawer = wrapper!.findComponent({ name: "DropoffDrawer" });
    drawer.vm.$emit("paths", drawer.props("cohort"));
    await flushPromises();
    expect(pa.paths.value.cohort?.name).toBe("Checkout drop-off");
    expect(pa.paths.value.cohort?.funnelId).toBe("Checkout0000000000000000001");
  });

  it("Add to dashboard does not reopen when the user comes back from the dashboard it opened (AC-53)", async () => {
    const shown = ref(true);
    await mountFunnels({}, shown);
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    await wrapper!.find('[data-test="rum-analytics-funnel-add-dashboard-btn"]').trigger("click");
    await flushPromises();
    expect(wrapper!.findComponent({ name: "AddToDashboard" }).exists()).toBe(true);
    shown.value = false;
    await settle();
    shown.value = true;
    await settle();
    expect(wrapper!.findComponent({ name: "AddToDashboard" }).exists()).toBe(false);
  });

  it("locks Add to dashboard and opens no dialog when dashboards are license-locked", async () => {
    const prev = store.state.zoConfig;
    store.state.zoConfig = { ...prev, features: { dashboards: "locked" } };
    try {
      await mountFunnels();
      await setSteps([
        ["p", "/a"],
        ["c", "b"],
      ]);
      const btn = wrapper!
        .findAllComponents({ name: "OButton" })
        .find((b) => b.attributes("data-test") === "rum-analytics-funnel-add-dashboard-btn")!;
      expect(btn.props("disabled")).toBe(true);
      expect(btn.props("iconLeft")).toBe("lock");
      await btn.trigger("click");
      await flushPromises();
      expect(wrapper!.findComponent({ name: "AddToDashboard" }).exists()).toBe(false);
    } finally {
      store.state.zoConfig = prev;
    }
  });

  it("adds a Sessions funnel without breakdown to a dashboard as a bar panel (AC-53)", async () => {
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    await wrapper!.find('[data-test="rum-analytics-funnel-add-dashboard-btn"]').trigger("click");
    await flushPromises();
    const dialog = wrapper!.findComponent({ name: "AddToDashboard" });
    expect(dialog.props("open")).toBe(true);
    const panels = dialog.props("panels") as { type: string; queries: { query: string }[] }[];
    expect(panels[0].type).toBe("bar");
    expect(panels[0].queries[0].query).toContain("unnest(make_array('1. /a', '2. b'))");
    useProductAnalytics().funnel.value = {
      ...useProductAnalytics().funnel.value,
      breakdown: "browser",
    };
    await settle();
    expect(
      wrapper!.find('[data-test="rum-analytics-funnel-add-dashboard-btn"]').attributes("disabled"),
    ).toBeDefined();
  });

  it("Alert me hands the alert form a star-free conversion alert at today's rate", async () => {
    alertCreationDialog.value = null;
    await mountFunnels();
    await setSteps([["p", "/a"]]);
    expect(
      wrapper!.find('[data-test="rum-analytics-funnel-alert-btn"]').attributes("disabled"),
    ).toBeDefined();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    await wrapper!.find('[data-test="rum-analytics-funnel-alert-btn"]').trigger("click");
    const prefill = alertCreationDialog.value!.prefill;
    expect(prefill.source).toBe("rumfunnel");
    expect(prefill.streamName).toBe("_rumdata");
    expect(prefill.sql).not.toMatch(/select[ ]+\*/i);
    expect(prefill.sql).toMatch(/ < 40$/);
    expect(prefill.warnings.map((w) => w.key)).toContain("rumFunnelSnapshot");
    alertCreationDialog.value = null;
  });

  it("locks Alert me and opens no alert form when alerts are license-locked", async () => {
    alertCreationDialog.value = null;
    const prev = store.state.zoConfig;
    store.state.zoConfig = { ...prev, features: { alerts: "locked" } };
    try {
      await mountFunnels();
      await setSteps([
        ["p", "/a"],
        ["c", "b"],
      ]);
      const btn = wrapper!
        .findAllComponents({ name: "OButton" })
        .find((b) => b.attributes("data-test") === "rum-analytics-funnel-alert-btn")!;
      expect(btn.props("disabled")).toBe(true);
      expect(btn.props("iconLeft")).toBe("lock");
      await btn.trigger("click");
      expect(alertCreationDialog.value).toBeNull();
    } finally {
      store.state.zoConfig = prev;
    }
  });

  const EVT = "EvtDashboards00000000000001";
  const EVENT_FUNNEL = encodeDef({
    s: [
      ["p", "/web/login"],
      ["e", EVT],
    ],
    u: "sessions",
    w: "session",
  });
  const has = (dt: string) => wrapper!.find(`[data-test="${dt}"]`).exists();
  const skeletonsIn = (dt: string) =>
    wrapper!.find(`[data-test="${dt}"]`).findAll(".bg-skeleton-base");
  const serveEvent = () => {
    const row = api.seedEvent("web", "Dashboards", {
      rules: [{ t: "view", op: "eq", value: "/web/dashboards" }],
    });
    api.events.delete(row.id);
    api.events.set(EVT, { ...row, id: EVT });
  };

  it("a named-event step waits for the events to load instead of counting zero under a deleted tag or a skeleton (F22, F30)", async () => {
    api.failNext("listEvents", 503);
    await mountFunnels({ funnel: EVENT_FUNNEL });
    expect(funnelSqls()).toEqual([]);
    expect(has("rum-analytics-funnel-events-unavailable")).toBe(true);
    expect(has("rum-analytics-funnel-step-1-unavailable")).toBe(true);
    expect(has("rum-analytics-funnel-step-1-deleted")).toBe(false);
    expect(skeletonsIn("rum-analytics-funnel-step-0")).toHaveLength(0);
    expect(has("rum-analytics-funnel-step-0-held")).toBe(true);
    expect(text("rum-analytics-funnel-step-1")).toContain("Named event");
    expect(wrapper!.text()).not.toContain(EVT);
    serveEvent();
    await wrapper!.find('[data-test="rum-analytics-funnel-events-retry-btn"]').trigger("click");
    await settle();
    expect(funnelSqls()).toHaveLength(1);
    expect(funnelSqls()[0]).toContain("/web/dashboards");
    expect(has("rum-analytics-funnel-events-unavailable")).toBe(false);
    expect(has("rum-analytics-funnel-step-1-unavailable")).toBe(false);
  });

  it("a first open of a funnel with a named-event step shows no failure banner or raw event id while the events load, and runs once (F24, F38)", async () => {
    serveEvent();
    const release = api.gate("listEvents");
    await mountFunnels({ funnel: EVENT_FUNNEL });
    expect(has("rum-analytics-funnel-events-unavailable")).toBe(false);
    expect(has("rum-analytics-funnel-events-forbidden")).toBe(false);
    expect(has("rum-analytics-funnel-step-1-unavailable")).toBe(false);
    expect(has("rum-analytics-funnel-step-1-deleted")).toBe(false);
    expect(funnelSqls()).toEqual([]);
    expect(skeletonsIn("rum-analytics-funnel-step-0").length).toBeGreaterThan(0);
    expect(has("rum-analytics-funnel-step-0-held")).toBe(false);
    expect(text("rum-analytics-funnel-step-1")).toContain("Named event");
    expect(wrapper!.text()).not.toContain(EVT);
    release();
    await settle();
    expect(api.service.listEvents).toHaveBeenCalledTimes(1);
    expect(funnelSqls()).toHaveLength(1);
    expect(funnelSqls()[0]).toContain("/web/dashboards");
    expect(has("rum-analytics-funnel-events-unavailable")).toBe(false);
  });

  it("no read access to named events says so, offers no Retry, never counts the step as zero and draws no endless skeletons (F25, F30)", async () => {
    api.failNext("listEvents", 403);
    await mountFunnels({ funnel: EVENT_FUNNEL });
    expect(has("rum-analytics-funnel-events-forbidden")).toBe(true);
    expect(has("rum-analytics-funnel-events-unavailable")).toBe(false);
    expect(has("rum-analytics-funnel-events-retry-btn")).toBe(false);
    expect(funnelSqls()).toEqual([]);
    for (const i of [0, 1]) {
      expect(skeletonsIn(`rum-analytics-funnel-step-${i}`)).toHaveLength(0);
      expect(has(`rum-analytics-funnel-step-${i}-held`)).toBe(true);
    }
    expect(text("rum-analytics-funnel-step-1")).toContain("Named event");
    expect(wrapper!.text()).not.toContain(EVT);
  });

  it("a funnel with no named-event step never shows held dashes while its panel is idle under forbidden events (F35)", async () => {
    api.failNext("listEvents", 403);
    await mountFunnels({ funnel: EVENT_FUNNEL });
    expect(has("rum-analytics-funnel-step-0-held")).toBe(true);
    useProductAnalytics().funnel.value = {
      steps: [
        { kind: "p", key: "/web/login" },
        { kind: "p", key: "/web" },
      ],
      unit: "sessions",
      window: "session",
      breakdown: null,
    };
    await flushPromises();
    expect(funnelSqls()).toEqual([]);
    for (const i of [0, 1]) {
      expect(has(`rum-analytics-funnel-step-${i}-held`)).toBe(false);
      expect(skeletonsIn(`rum-analytics-funnel-step-${i}`).length).toBeGreaterThan(0);
    }
    await settle();
    expect(funnelSqls()).toHaveLength(1);
    expect(has("rum-analytics-funnel-step-0-count")).toBe(true);
  });

  it("a shared link naming a deleted event drops the step before the funnel's first run (D-45)", async () => {
    await mountFunnels({ funnel: EVENT_FUNNEL });
    expect(useProductAnalytics().funnel.value.steps).toEqual([{ kind: "p", key: "/web/login" }]);
    expect(useProductAnalytics().deletedEventLink.value).toBe(true);
    expect(funnelSqls().length).toBeGreaterThan(0);
    for (const sql of funnelSqls()) {
      expect(sql.match(/AS m\d+/g)).toHaveLength(1);
      expect(sql).not.toContain("1 = 0");
    }
  });

  it("a funnel run in flight when the events become unavailable never lands on the held panel (F27)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    routes = [
      [
        /FROM ps LIMIT 1/,
        async (sql: string) => {
          await gate;
          return funnelHit(sql);
        },
      ],
      ...baseRoutes(),
    ];
    respond();
    serveEvent();
    await mountFunnels({ funnel: EVENT_FUNNEL });
    expect(funnelSqls()).toHaveLength(1);
    resetNamedEvents();
    api.failNext("listEvents", 503);
    await settle();
    expect(has("rum-analytics-funnel-events-unavailable")).toBe(true);
    release();
    await settle();
    expect(has("rum-analytics-funnel-step-0-count")).toBe(false);
    expect(funnelSqls()).toHaveLength(1);
  });

  it("a failed funnel search shows Retry for the funnel only (AC-9)", async () => {
    routes = [
      [
        /FROM ps LIMIT 1/,
        () => Promise.reject({ response: { status: 429, data: { message: "busy" } } }),
      ],
      ...baseRoutes(),
    ];
    respond();
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    expect(text("rum-analytics-funnel-error")).toContain("429");
    routes = baseRoutes();
    respond();
    await wrapper!.find('[data-test="rum-analytics-funnel-retry-btn"]').trigger("click");
    await settle();
    expect(text("rum-analytics-funnel-step-0-count")).toBe("200");
  });

  it("a partial funnel result says it may be incomplete and holds back Alert me", async () => {
    const base = vi.mocked(searchService.search).getMockImplementation()!;
    vi.mocked(searchService.search).mockImplementation((async (args: {
      query: { query: { sql: string } };
    }) => {
      const res = (await base(args as never)) as { data: Record<string, unknown> };
      if (/FROM ps LIMIT 1/.test(args.query.query.sql)) res.data.is_partial = true;
      return res;
    }) as never);
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    expect(text("rum-analytics-funnel-partial")).toContain("may be incomplete");
    expect(text("rum-analytics-funnel-step-0-count")).toBe("200");
    expect(
      wrapper!.find('[data-test="rum-analytics-funnel-alert-btn"]').attributes("disabled"),
    ).toBeDefined();
  });

  it("an empty step 1 keeps the builder, so its steps can still be edited", async () => {
    routes = [[/FROM ps LIMIT 1/, [{ c1: 0, c2: 0, seen1: 0, seen2: 0 }]], ...baseRoutes()];
    respond();
    await mountFunnels();
    await setSteps([
      ["p", "/nowhere"],
      ["c", "b"],
    ]);
    expect(text("rum-analytics-funnel-step1-empty")).toContain("/nowhere");
    await wrapper!.find('[data-test="rum-analytics-funnel-step-0-remove"]').trigger("click");
    await settle();
    expect(useProductAnalytics().funnel.value.steps.map((s) => s.key)).toEqual(["b"]);
  });

  it("drops next-step suggestions as soon as the steps change, so one cannot be added twice", async () => {
    await mountFunnels();
    await setSteps([["p", "/web/logs"]]);
    await openAddStep();
    expect(wrapper!.find('[data-test="rum-analytics-funnel-suggestion-0"]').exists()).toBe(true);
    await wrapper!.find('[data-test="rum-analytics-funnel-suggestion-0"]').trigger("click");
    await flushPromises();
    expect(wrapper!.find('[data-test="rum-analytics-funnel-suggestion-0"]').exists()).toBe(false);
  });

  it("a failed suggestions query shows its own error state instead of silently disappearing (o2-enterprise#2799)", async () => {
    routes = [
      [/nu0 AS/, () => Promise.reject({ response: { status: 400, data: { message: "bad" } } })],
      ...baseRoutes().filter(([re]) => re.source !== /nu0 AS/.source),
    ];
    respond();
    await mountFunnels();
    await setSteps([["p", "/web/logs"]]);
    await openAddStep();
    expect(wrapper!.find('[data-test="rum-analytics-funnel-suggestion-0"]').exists()).toBe(false);
    expect(text("rum-analytics-funnel-suggestions-error")).toContain("400");
    const funnelCallsBeforeRetry = funnelSqls().length;
    routes = baseRoutes();
    respond();
    await wrapper!
      .find('[data-test="rum-analytics-funnel-suggestions-retry-btn"]')
      .trigger("click");
    await settle();
    expect(wrapper!.find('[data-test="rum-analytics-funnel-suggestions-error"]').exists()).toBe(
      false,
    );
    expect(wrapper!.find('[data-test="rum-analytics-funnel-suggestion-0"]').exists()).toBe(true);
    // Retrying the suggestions row is cheaper than a full recompute: the funnel counts
    // are already known good, so only the "next" panel's query should run again.
    expect(funnelSqls().length).toBe(funnelCallsBeforeRetry);
  });

  it("returning while a run was cut short reloads the funnel and its suggestions", async () => {
    const shown = ref(true);
    await mountFunnels({}, shown);
    const base = vi.mocked(searchService.search).getMockImplementation()!;
    // A real search rejects once its signal aborts, which is what leaving the tab does.
    vi.mocked(searchService.search).mockImplementation(((args: {
      query: { query: { sql: string } };
      signal?: AbortSignal;
    }) =>
      /FROM ps LIMIT 1/.test(args.query.query.sql)
        ? new Promise((_r, reject) =>
            args.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
          )
        : base(args as never)) as never);
    const pa = useProductAnalytics();
    pa.funnel.value = {
      steps: [{ kind: "p", key: "/web/logs" }],
      unit: "sessions",
      window: "session",
      breakdown: null,
    };
    await settle();
    shown.value = false;
    await settle();
    respond();
    shown.value = true;
    await settle();
    await openAddStep();
    expect(wrapper!.find('[data-test="rum-analytics-funnel-suggestion-0"]').exists()).toBe(true);
  });

  it("a Refresh while the tab is hidden is applied on return", async () => {
    const shown = ref(true);
    await mountFunnels({}, shown);
    useProductAnalytics().setScope({
      datetime: {
        valueType: "absolute",
        startTime: 1789000000000000,
        endTime: 1790000000000000,
        relativeTimePeriod: null,
      },
    });
    await settle();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    shown.value = false;
    await settle();
    await useProductAnalytics().refresh();
    await settle();
    const before = funnelSqls().length;
    shown.value = true;
    await settle();
    expect(funnelSqls().length).toBe(before + 1);
  });

  it("names its icon-only buttons for screen readers", async () => {
    await mountFunnels();
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    expect(wrapper!.find('[data-test="rum-analytics-funnel-add-step-btn"]').text()).toBe(
      "Add step",
    );
    for (const dt of [
      "rum-analytics-funnel-step-0-filters",
      "rum-analytics-funnel-step-0-remove",
    ]) {
      expect(wrapper!.find(`[data-test="${dt}"]`).attributes("aria-label"), dt).toBeTruthy();
    }
    expect(wrapper!.find('[data-test="rum-analytics-funnel-alert-btn"]').text()).toBe("Alert");
    expect(wrapper!.find('[data-test="rum-analytics-funnel-add-dashboard-btn"]').text()).toBe(
      "Add to dashboard",
    );
  });

  it("explains a disabled Alert me or Add to dashboard by its real reason", async () => {
    const tips = () =>
      wrapper!.findAllComponents(OTooltip).map((c) => String(c.props("content") ?? ""));
    routes = [[/FROM ps LIMIT 1/, () => new Promise<Hit[]>(() => undefined)], ...baseRoutes()];
    respond();
    await mountFunnels();
    await setSteps([["p", "/a"]]);
    expect(tips()).toContain("Add a second step to add this funnel to a dashboard");
    await setSteps([
      ["p", "/a"],
      ["c", "b"],
    ]);
    expect(tips()).toContain("Wait for the funnel to finish counting");
  });

  it("refuses a step that would make the funnel too long to keep in its link", async () => {
    await mountFunnels();
    const long = (c: string) => `/${c.repeat(1000)}`;
    await setSteps([
      ["p", long("a")],
      ["p", long("b")],
      ["p", long("c")],
      ["p", long("d")],
      ["p", long("e")],
    ]);
    const pa = useProductAnalytics();
    for (const c of ["f", "g", "h", "i"]) {
      await openAddStep();
      const builder = wrapper!.findComponent({ name: "FunnelAddStep" });
      (builder.vm as unknown as { add: (s: { kind: "p"; key: string }) => void }).add({
        kind: "p",
        key: long(c),
      });
      await flushPromises();
    }
    await settle();
    const encoded = encodeDef({
      s: pa.funnel.value.steps.map((s) => [s.kind, s.key]),
      u: "sessions",
      w: "session",
    });
    expect(encoded.length).toBeLessThanOrEqual(8192);
    expect(decodeDef(router.currentRoute.value.query.funnel as string)).toBeDefined();
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("too long") }),
    );
  });

  it("Clear on an opened saved funnel with edits asks first, and keeps it when declined", async () => {
    const row = api.seedFunnel("web", "Signup", {
      s: [
        ["p", "/a"],
        ["p", "/b"],
      ],
      u: "sessions",
      w: "session",
    });
    await mountFunnels();
    await useSavedFunnels().load("org1", "web", true);
    const pa = useProductAnalytics();
    pa.openSavedFunnel(useSavedFunnels().funnels.value.find((f) => f.id === row.id)!);
    pa.funnel.value = {
      ...pa.funnel.value,
      steps: [...pa.funnel.value.steps, { kind: "p", key: "/c" }],
    };
    await settle();
    confirmSpy.mockResolvedValueOnce(false);
    await wrapper!.find('[data-test="rum-analytics-funnel-clear-btn"]').trigger("click");
    await settle();
    expect(confirmSpy).toHaveBeenCalled();
    expect(pa.openedFunnel.value?.id).toBe(row.id);
    expect(pa.funnel.value.steps).toHaveLength(3);
  });

  describe("saved funnels (G8)", () => {
    const LOGIN_WEB = {
      s: [
        ["p", "/web/login"],
        ["p", "/web"],
      ],
      u: "sessions",
      w: "session",
    };
    const CARRIED = encodeDef({
      s: [
        ["p", "/x"],
        ["p", "/y"],
      ],
      u: "sessions",
      w: "session",
    });

    it("an sf link opens the saved funnel by name over the funnel it carried (AC-70)", async () => {
      routes = baseRoutes();
      respond();
      const row = api.seedFunnel("web", "Signup", LOGIN_WEB);
      await mountFunnels({ sf: row.id, funnel: CARRIED });
      await settle();
      expect(useProductAnalytics().funnel.value.steps.map((x) => x.key)).toEqual([
        "/web/login",
        "/web",
      ]);
      expect(text("rum-analytics-funnel-saved-name")).toBe("Signup");
      expect(router.currentRoute.value.query.sf).toBe(row.id);
      expect(decodeDef(router.currentRoute.value.query.funnel as string)).toEqual(LOGIN_WEB);
      expect(funnelSqls().every((q) => !q.includes("'/x'"))).toBe(true);
      await wrapper!.find('[data-test="rum-analytics-funnel-add-dashboard-btn"]').trigger("click");
      await flushPromises();
      const panels = wrapper!.findComponent({ name: "AddToDashboard" }).props("panels") as {
        title: string;
      }[];
      expect(panels[0].title).toBe("Signup");
    });

    it("an sf link whose funnel is gone keeps the carried funnel, says so and drops sf (AC-70)", async () => {
      routes = baseRoutes();
      respond();
      await mountFunnels({ sf: "Missing0000000000000000001A", funnel: CARRIED });
      await settle();
      expect(useProductAnalytics().funnel.value.steps.map((x) => x.key)).toEqual(["/x", "/y"]);
      expect(text("rum-analytics-funnel-saved-missing")).toBe(
        "This link's saved funnel is no longer available; showing the funnel it held when shared",
      );
      expect(router.currentRoute.value.query.sf).toBeUndefined();
      expect(text("rum-analytics-funnel-saved-name")).toBe("Unsaved funnel");
    });

    it("a saved funnel whose named-event step was deleted opens with it tagged and stays editable (AC-69)", async () => {
      routes = baseRoutes();
      respond();
      const gone = "GoneEvent000000000000000001";
      const row = api.seedFunnel("web", "With event", {
        ...LOGIN_WEB,
        s: [
          ["p", "/web/login"],
          ["e", gone],
        ],
      });
      await mountFunnels({ sf: row.id });
      await settle();
      expect(useProductAnalytics().funnel.value.steps).toEqual([
        { kind: "p", key: "/web/login" },
        { kind: "e", key: gone },
      ]);
      expect(has("rum-analytics-funnel-step-1-deleted")).toBe(true);
      expect(useProductAnalytics().deletedEventLink.value).toBe(false);
      const pa = useProductAnalytics();
      pa.funnel.value = { ...pa.funnel.value, unit: "users" };
      await settle();
      expect(
        wrapper!.find('[data-test="rum-analytics-funnel-save-btn"]').attributes("disabled"),
      ).toBe(undefined);
    });

    it("a saved funnel whose first step names a deleted event keeps the builder with it tagged, not the empty step-1 state (AC-69)", async () => {
      // A deleted event compiles to no match, so the engine counts no one at step 1.
      routes = [
        [/FROM ps LIMIT 1|FROM pu LIMIT 1/, [{ c1: 0, c2: 0, seen1: 0, seen2: 0 }]],
        ...baseRoutes(),
      ];
      respond();
      const gone = "GoneEvent000000000000000001";
      const row = api.seedFunnel("web", "Gone first", {
        ...LOGIN_WEB,
        s: [
          ["e", gone],
          ["p", "/web"],
        ],
      });
      await mountFunnels({ sf: row.id });
      await settle();
      expect(text("rum-analytics-funnel-saved-name")).toBe("Gone first");
      expect(funnelSqls().length).toBeGreaterThan(0);
      expect(has("rum-analytics-funnel-step1-empty")).toBe(false);
      expect(has("rum-analytics-funnel-step-0-deleted")).toBe(true);
      expect(has("rum-analytics-funnel-step-1-deleted")).toBe(false);
    });

    it("an empty builder keeps its header and quick starts, but lists no saved funnels, which live on the list page (AC-58, AC-67)", async () => {
      routes = baseRoutes();
      respond();
      api.seedFunnel("web", "Signup", LOGIN_WEB);
      await mountFunnels();
      await settle();
      expect(has("rum-analytics-funnel-cold")).toBe(true);
      expect(has("rum-analytics-funnel-back-btn")).toBe(true);
      expect(text("rum-analytics-funnel-saved-name")).toBe("Unsaved funnel");
      expect(has("rum-analytics-funnel-quick-starts")).toBe(true);
      expect(has("rum-analytics-funnel-saved-list")).toBe(false);
      expect(has("rum-analytics-saved-funnel-row-0")).toBe(false);
      expect(has("rum-analytics-funnel-saved-btn")).toBe(false);
    });

    it("Save stores the funnel's compiled, time-relative SQL beside its def", async () => {
      routes = baseRoutes();
      respond();
      await mountFunnels({ funnel: encodeDef(LOGIN_WEB) });
      await settle();
      await wrapper!.find('[data-test="rum-analytics-funnel-save-btn"]').trigger("click");
      await settle();
      const input = document.querySelector<HTMLInputElement>(
        '[data-test="rum-analytics-save-funnel-name"] input',
      )!;
      input.value = "Login to home";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await flushPromises();
      document
        .querySelector("#rum-analytics-save-funnel-form")!
        .dispatchEvent(new Event("submit", { cancelable: true }));
      await settle();
      const [body] = api.bodies("createFunnel");
      expect(body).toMatchObject({ name: "Login to home", def: LOGIN_WEB });
      expect(body.sql).toBe(funnelSqls()[0]);
      expect(body.sql).not.toMatch(/_timestamp >= \d/);
      expect(router.currentRoute.value.query.sf).toBe(useProductAnalytics().openedFunnel.value?.id);
    });

    const submitSave = async (name: string) => {
      await wrapper!.find('[data-test="rum-analytics-funnel-save-btn"]').trigger("click");
      await settle();
      const input = document.querySelector<HTMLInputElement>(
        '[data-test="rum-analytics-save-funnel-name"] input',
      )!;
      input.value = name;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await flushPromises();
      document
        .querySelector("#rum-analytics-save-funnel-form")!
        .dispatchEvent(new Event("submit", { cancelable: true }));
      await settle();
    };
    const usersSql = (sql: unknown) => /left_out/.test(String(sql));

    it("the stored def and sql are one definition: a Users funnel stores Users SQL (F49)", async () => {
      routes = baseRoutes();
      respond();
      const users = { ...LOGIN_WEB, u: "users", w: "7d" };
      await mountFunnels({ funnel: encodeDef(users) });
      await settle();
      await submitSave("Users funnel");
      const [body] = api.bodies("createFunnel");
      expect(body.def).toEqual(users);
      expect(usersSql(body.sql)).toBe(true);
      expect(body.sql).toBe(funnelSqls().at(-1));
    });

    it("a Users funnel cannot be saved while Users cannot be counted, so def and sql never disagree (F49)", async () => {
      routes = baseRoutes().map(([re, v]) =>
        String(re) === String(/total_s/)
          ? [re, [{ u: "guest", s: 300, total_s: 300, n_values: 1 }]]
          : [re, v],
      ) as Route[];
      respond();
      await mountFunnels({ funnel: encodeDef({ ...LOGIN_WEB, u: "users", w: "7d" }) });
      await settle();
      expect(has("rum-analytics-funnel-users-fallback")).toBe(true);
      expect(usersSql(funnelSqls().at(-1))).toBe(false);
      const save = wrapper!.find('[data-test="rum-analytics-funnel-save-btn"]');
      expect(save.attributes("disabled")).toBeDefined();
      useProductAnalytics().funnel.value = {
        ...useProductAnalytics().funnel.value,
        unit: "sessions",
        window: "session",
      };
      await settle();
      await submitSave("Sessions funnel");
      const [body] = api.bodies("createFunnel");
      expect(body.def).toEqual(LOGIN_WEB);
      expect(usersSql(body.sql)).toBe(false);
    });

    it("an sf link whose list fails to load keeps sf and the carried funnel and offers Retry, never 'no longer available' (F50)", async () => {
      routes = baseRoutes();
      respond();
      const row = api.seedFunnel("web", "Signup", LOGIN_WEB);
      api.failNext("listFunnels", 503);
      await mountFunnels({ sf: row.id, funnel: CARRIED });
      await settle();
      expect(useProductAnalytics().funnel.value.steps.map((x) => x.key)).toEqual(["/x", "/y"]);
      expect(has("rum-analytics-funnel-saved-missing")).toBe(false);
      expect(router.currentRoute.value.query.sf).toBe(row.id);
      expect(text("rum-analytics-funnel-saved-link-failed")).toContain(
        "This link's saved funnel could not be loaded; showing the funnel it held when shared",
      );
      await wrapper!
        .find('[data-test="rum-analytics-funnel-saved-link-retry-btn"]')
        .trigger("click");
      await settle();
      expect(text("rum-analytics-funnel-saved-name")).toBe("Signup");
      expect(useProductAnalytics().funnel.value.steps.map((x) => x.key)).toEqual([
        "/web/login",
        "/web",
      ]);
      expect(router.currentRoute.value.query.sf).toBe(row.id);
      expect(has("rum-analytics-funnel-saved-link-failed")).toBe(false);
    });

    it("an sf link whose by-id read fails is not missing; a later 404 is (F50)", async () => {
      routes = baseRoutes();
      respond();
      const id = "Missing0000000000000000001A";
      api.failNext("getFunnel", 503);
      await mountFunnels({ sf: id, funnel: CARRIED });
      await settle();
      expect(has("rum-analytics-funnel-saved-missing")).toBe(false);
      expect(has("rum-analytics-funnel-saved-link-failed")).toBe(true);
      expect(router.currentRoute.value.query.sf).toBe(id);
      await wrapper!
        .find('[data-test="rum-analytics-funnel-saved-link-retry-btn"]')
        .trigger("click");
      await settle();
      expect(has("rum-analytics-funnel-saved-link-failed")).toBe(false);
      expect(has("rum-analytics-funnel-saved-missing")).toBe(true);
      expect(router.currentRoute.value.query.sf).toBeUndefined();
      expect(useProductAnalytics().funnel.value.steps.map((x) => x.key)).toEqual(["/x", "/y"]);
    });

    it("an sf link the role cannot read says so and keeps sf, never 'no longer available' (F50)", async () => {
      routes = baseRoutes();
      respond();
      const id = "Signup00000000000000000001A";
      api.failNext("listFunnels", 403);
      await mountFunnels({ sf: id, funnel: CARRIED });
      await settle();
      expect(has("rum-analytics-funnel-saved-missing")).toBe(false);
      expect(text("rum-analytics-funnel-saved-link-forbidden")).toBe(
        "Your role cannot read RUM data (the _rumdata stream), so saved funnels are not shown",
      );
      expect(has("rum-analytics-funnel-saved-link-retry-btn")).toBe(false);
      expect(router.currentRoute.value.query.sf).toBe(id);
    });

    it("a link issue belongs to its org, app and link: an app switch drops it and reads the link there, and switching back reads it again (F56)", async () => {
      routes = baseRoutes();
      respond();
      const row = api.seedFunnel("web", "Signup", LOGIN_WEB);
      api.failNext("listFunnels", 503);
      await mountFunnels({ sf: row.id, funnel: CARRIED });
      await settle();
      expect(has("rum-analytics-funnel-saved-link-failed")).toBe(true);
      const pa = useProductAnalytics();
      const release = api.gate("listFunnels");
      pa.setScope({ app: "mobile" }, true);
      await settle();
      expect(has("rum-analytics-funnel-saved-link-failed")).toBe(false);
      expect(api.service.listFunnels).toHaveBeenLastCalledWith("org1", "mobile");
      pa.setScope({ app: "web" }, true);
      release();
      await settle();
      expect(api.service.listFunnels).toHaveBeenLastCalledWith("org1", "web");
      expect(has("rum-analytics-funnel-saved-link-failed")).toBe(false);
      expect(text("rum-analytics-funnel-saved-name")).toBe("Signup");
      expect(router.currentRoute.value.query.sf).toBe(row.id);
    });

    it("re-entering the same sf link reads it again instead of keeping the old failure (F56)", async () => {
      routes = baseRoutes();
      respond();
      const row = api.seedFunnel("web", "Signup", LOGIN_WEB);
      api.failNext("listFunnels", 503);
      const shown = ref(true);
      await mountFunnels({ sf: row.id, funnel: CARRIED }, shown);
      await settle();
      expect(has("rum-analytics-funnel-saved-link-failed")).toBe(true);
      shown.value = false;
      await settle();
      const calls = api.service.listFunnels.mock.calls.length;
      shown.value = true;
      await settle();
      expect(api.service.listFunnels.mock.calls.length).toBe(calls + 1);
      expect(has("rum-analytics-funnel-saved-link-failed")).toBe(false);
      expect(text("rum-analytics-funnel-saved-name")).toBe("Signup");

      const pa = useProductAnalytics();
      api.failNext("listFunnels", 503);
      await useSavedFunnels().load("org1", "web", true);
      pa.initFromRoute({ app: "web", period: "7d", sf: row.id, funnel: CARRIED });
      await settle();
      expect(has("rum-analytics-funnel-saved-link-failed")).toBe(true);
      await useSavedFunnels().load("org1", "web", true);
      pa.initFromRoute({ app: "web", period: "7d", sf: row.id, funnel: CARRIED });
      await settle();
      expect(has("rum-analytics-funnel-saved-link-failed")).toBe(false);
      expect(text("rum-analytics-funnel-saved-name")).toBe("Signup");
      expect(router.currentRoute.value.query.sf).toBe(row.id);
    });

    it("an sf link whose list load was superseded by a forced reload waits for that reload and is never marked missing (F56)", async () => {
      routes = baseRoutes();
      respond();
      const row = api.seedFunnel("web", "Signup", LOGIN_WEB);
      const first = api.gate("listFunnels");
      const second = api.gate("listFunnels");
      await mountFunnels({ sf: row.id, funnel: CARRIED });
      void useSavedFunnels().load("org1", "web", true);
      await flushPromises();
      first();
      await settle();
      expect(has("rum-analytics-funnel-saved-missing")).toBe(false);
      expect(router.currentRoute.value.query.sf).toBe(row.id);
      expect(useProductAnalytics().funnel.value.steps.map((x) => x.key)).toEqual(["/x", "/y"]);
      second();
      await settle();
      expect(has("rum-analytics-funnel-saved-missing")).toBe(false);
      expect(text("rum-analytics-funnel-saved-name")).toBe("Signup");
      expect(router.currentRoute.value.query.sf).toBe(row.id);
    });

    it("a list load superseded twice keeps joining the newest reload and never reports a failure (F61)", async () => {
      routes = baseRoutes();
      respond();
      const row = api.seedFunnel("web", "Signup", LOGIN_WEB);
      const first = api.gate("listFunnels");
      const second = api.gate("listFunnels");
      const third = api.gate("listFunnels");
      await mountFunnels({ sf: row.id, funnel: CARRIED });
      void useSavedFunnels().load("org1", "web", true);
      await flushPromises();
      first();
      await settle();
      void useSavedFunnels().load("org1", "web", true);
      await flushPromises();
      second();
      await settle();
      expect(has("rum-analytics-funnel-saved-link-failed")).toBe(false);
      expect(has("rum-analytics-funnel-saved-missing")).toBe(false);
      expect(router.currentRoute.value.query.sf).toBe(row.id);
      third();
      await settle();
      expect(has("rum-analytics-funnel-saved-link-failed")).toBe(false);
      expect(text("rum-analytics-funnel-saved-name")).toBe("Signup");
      expect(router.currentRoute.value.query.sf).toBe(row.id);
    });

    it("Back to a URL carrying this tab's edits to a saved funnel keeps them, not the stored steps", async () => {
      routes = baseRoutes();
      respond();
      const row = api.seedFunnel("web", "Signup", LOGIN_WEB);
      await mountFunnels({ sf: row.id });
      await settle();
      const pa = useProductAnalytics();
      pa.funnel.value = {
        ...pa.funnel.value,
        steps: [...pa.funnel.value.steps, { kind: "p", key: "/mine" }],
      };
      await settle();
      pa.initFromRoute({ ...router.currentRoute.value.query });
      await (wrapper!.vm as unknown as { compute: (f?: boolean) => Promise<void> }).compute();
      await settle();
      expect(pa.funnel.value.steps.map((x) => x.key)).toEqual(["/web/login", "/web", "/mine"]);
      expect(pa.openedFunnel.value?.id).toBe(row.id);
    });

    it("asks the browser before a reload drops edits to an opened saved funnel", async () => {
      routes = baseRoutes();
      respond();
      const row = api.seedFunnel("web", "Signup", LOGIN_WEB);
      await mountFunnels({ sf: row.id });
      await settle();
      const unload = () => {
        const e = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(e);
        return e.defaultPrevented;
      };
      expect(unload()).toBe(false);
      const pa = useProductAnalytics();
      pa.funnel.value = { ...pa.funnel.value, unit: "users" };
      await settle();
      expect(unload()).toBe(true);
    });

    it("returning to the tab re-reads a failed link quietly, so the load failure toasts once per episode (F62)", async () => {
      routes = baseRoutes();
      respond();
      const row = api.seedFunnel("web", "Signup", LOGIN_WEB);
      const loadToasts = () =>
        toastSpy.mock.calls.filter(
          ([o]) =>
            String((o as { message: unknown }).message) === "Saved funnels could not be loaded",
        ).length;
      api.failNext("listFunnels", 503);
      const shown = ref(true);
      await mountFunnels({ sf: row.id, funnel: CARRIED }, shown);
      await settle();
      expect(has("rum-analytics-funnel-saved-link-failed")).toBe(true);
      expect(loadToasts()).toBe(1);
      api.failNext("listFunnels", 503);
      shown.value = false;
      await settle();
      const calls = api.service.listFunnels.mock.calls.length;
      shown.value = true;
      await settle();
      expect(api.service.listFunnels.mock.calls.length).toBe(calls + 1);
      expect(has("rum-analytics-funnel-saved-link-failed")).toBe(true);
      expect(loadToasts()).toBe(1);
      api.failNext("listFunnels", 503);
      await wrapper!
        .find('[data-test="rum-analytics-funnel-saved-link-retry-btn"]')
        .trigger("click");
      await settle();
      expect(loadToasts()).toBe(2);
    });
  });

  describe("pa gap fixes: funnels", () => {
    const svc = api.service as unknown as Record<string, Mock>;
    const CURRENT_HASH = "0123456789abcdef";
    const settingsOf = (app: string, extra: Record<string, unknown> = {}) => ({
      id: `settings-${app}`.padEnd(27, "0"),
      app,
      bots: true,
      builtinBots: {
        version: 1,
        families: ["HeadlessChrome", "PhantomJS", "Spider"],
        devices: ["Spider"],
      },
      sessions: [],
      pages: [],
      version: 1,
      rulesHash: CURRENT_HASH,
      createdBy: "admin@x.com",
      createdAt: 1,
      updatedBy: "admin@x.com",
      updatedAt: 1,
      ...extra,
    });
    const LOGIN_WEB = {
      s: [
        ["p", "/web/login"],
        ["p", "/web"],
      ],
      u: "sessions",
      w: "session",
    };
    const THREE = (u: string, w: string, x: unknown[]) =>
      encodeDef({
        s: [
          ["p", "/web"],
          ["p", "/web/logs"],
          ["p", "/web/billings"],
        ],
        u,
        w,
        x,
      } as never);
    const BETWEEN = { s: ["p", "/web/ingestion"], a: 2, b: 3 };
    const pageText = () => document.body.textContent ?? "";

    beforeEach(() => {
      svc.getAppSettings = vi.fn(async (_org: string, app: string) => ({ data: settingsOf(app) }));
    });
    afterEach(() => {
      delete svc.getAppSettings;
    });

    // Each mount starts from a clean module state so two opened funnels can be compared.
    const openedSavedText = async (fields: Record<string, unknown>) => {
      wrapper?.unmount();
      wrapper = null;
      document.body.innerHTML = "";
      resetProductAnalytics();
      resetSavedFunnels();
      resetFunnelDraft();
      api.reset();
      // reset() restores the default settings, whose hash would not match the rows' currentRulesHash.
      svc.getAppSettings.mockImplementation(async (_org: string, app: string) => ({
        data: settingsOf(app),
      }));
      routes = baseRoutes();
      respond();
      const row = api.seedFunnel("web", "Signup", LOGIN_WEB, fields);
      await mountFunnels({ sf: row.id });
      await settle();
      expect(text("rum-analytics-funnel-saved-name")).toBe("Signup");
      return wrapper!.text();
    };

    it("P7-R11: a saved funnel whose stored rulesHash differs from currentRulesHash shows the stale banner, and a NULL stored hash counts as changed", async () => {
      const fresh = await openedSavedText({
        rulesHash: CURRENT_HASH,
        currentRulesHash: CURRENT_HASH,
      });
      const changed = await openedSavedText({
        rulesHash: "aaaaaaaaaaaaaaaa",
        currentRulesHash: CURRENT_HASH,
      });
      const nullHash = await openedSavedText({ rulesHash: null, currentRulesHash: CURRENT_HASH });
      expect(changed.length).toBeGreaterThan(fresh.length);
      expect(nullHash).toBe(changed);
    }, 30_000);

    const leafTexts = () =>
      new Set(
        [...document.body.querySelectorAll("*")]
          .filter((el) => el.children.length === 0)
          .map((el) => el.textContent?.trim() ?? "")
          .filter(Boolean),
      );

    it("P7-R11: Save on a stale saved funnel stores the current rules_hash and clears the stale banner", async () => {
      await openedSavedText({ rulesHash: CURRENT_HASH, currentRulesHash: CURRENT_HASH });
      const freshLeaves = leafTexts();
      await openedSavedText({ rulesHash: "aaaaaaaaaaaaaaaa", currentRulesHash: CURRENT_HASH });
      const banner = [...leafTexts()].filter((t) => !freshLeaves.has(t));
      expect(banner.length).toBeGreaterThan(0);
      const update = api.service.updateFunnel.getMockImplementation()!;
      api.service.updateFunnel.mockImplementation(async (...args: never[]) => {
        const [, , id, body] = args as unknown as [string, string, string, Record<string, unknown>];
        const res = (await update(...args)) as { data: Record<string, unknown> };
        const stored = api.funnels.get(id)!;
        stored.rulesHash = body.rules_hash ?? null;
        stored.currentRulesHash = CURRENT_HASH;
        return {
          data: { ...res.data, rulesHash: stored.rulesHash, currentRulesHash: CURRENT_HASH },
        };
      });
      const pa = useProductAnalytics();
      pa.funnel.value = {
        ...pa.funnel.value,
        steps: [
          { kind: "p", key: "/web/login" },
          { kind: "p", key: "/web/logs" },
        ],
      };
      await settle();
      await wrapper!.find('[data-test="rum-analytics-funnel-save-btn"]').trigger("click");
      await settle();
      expect(api.bodies("updateFunnel").at(-1)).toMatchObject({ rules_hash: CURRENT_HASH });
      const after = leafTexts();
      expect(banner.filter((t) => after.has(t))).toEqual([]);
    }, 30_000);

    it("an unchanged stale funnel can be saved to refresh its sql, while an unchanged fresh one cannot", async () => {
      const save = () => wrapper!.find('[data-test="rum-analytics-funnel-save-btn"]');
      await openedSavedText({ rulesHash: CURRENT_HASH, currentRulesHash: CURRENT_HASH });
      expect(save().attributes("disabled")).toBeDefined();
      await openedSavedText({ rulesHash: "aaaaaaaaaaaaaaaa", currentRulesHash: CURRENT_HASH });
      expect(save().attributes("disabled")).toBeUndefined();
      await save().trigger("click");
      await settle();
      expect(api.bodies("updateFunnel").at(-1)).toMatchObject({ rules_hash: CURRENT_HASH });
    }, 30_000);

    it("P7-R11: Save is disabled when the app's settings failed to load", async () => {
      svc.getAppSettings = vi.fn(async () => {
        throw { response: { status: 503, data: {} } };
      });
      await mountFunnels({ funnel: encodeDef(LOGIN_WEB) });
      await settle();
      const save = wrapper!.find('[data-test="rum-analytics-funnel-save-btn"]');
      expect(save.exists()).toBe(true);
      expect(save.attributes("disabled")).toBeDefined();
    });

    it("P6-R2: a saved funnel with an unknown key in an exclusion shows This funnel needs a newer version", async () => {
      const row = api.seedFunnel("web", "Future", {
        ...LOGIN_WEB,
        x: [{ s: ["p", "/web/ingestion"], a: 1, b: 2, zz: 1 }],
      });
      await mountFunnels({ sf: row.id });
      await settle();
      expect(pageText()).toContain("This funnel needs a newer version");
    });

    it("P6-R2: a funnel link with an unknown key in a step's options shows This funnel needs a newer version", async () => {
      await mountFunnels({
        funnel: encodeDef({
          ...LOGIN_WEB,
          s: [["p", "/web/login", { min: 1000, zz: 1 }], ...LOGIN_WEB.s.slice(1)],
        } as never),
      });
      await settle();
      expect(pageText()).toContain("This funnel needs a newer version");
    });

    it("P7-R12: a Sessions funnel with an exclusion says Exclusions are checked per session", async () => {
      await mountFunnels({ funnel: THREE("sessions", "session", [BETWEEN]) });
      await settle();
      expect(pageText()).toContain("Exclusions are checked per session");
      expect(pageText()).not.toContain("across sessions within");
    });

    it("P7-R12: a Users funnel with a 7d window says the exclusions are checked across sessions within 7 days", async () => {
      await mountFunnels({ funnel: THREE("users", "7d", [BETWEEN]) });
      await settle();
      expect(pageText()).toContain("across sessions within 7 days");
      expect(pageText()).not.toContain("Exclusions are checked per session");
    });

    it("P7-R12: a Users funnel with a 1d window says Exclusions are checked across sessions within 1 day", async () => {
      await mountFunnels({ funnel: THREE("users", "1d", [BETWEEN]) });
      await settle();
      expect(pageText()).toContain("Exclusions are checked across sessions within 1 day");
    });

    it("P7-R12: removing a step an exclusion references drops that exclusion and toasts its name", async () => {
      await mountFunnels({ funnel: THREE("sessions", "session", [BETWEEN]) });
      await settle();
      toastSpy.mockClear();
      await wrapper!.find('[data-test="rum-analytics-funnel-step-2-remove"]').trigger("click");
      await settle();
      const sent = decodeDef(router.currentRoute.value.query.funnel as string) as {
        s: unknown[];
        x?: unknown[];
      };
      expect(sent.s).toEqual([
        ["p", "/web"],
        ["p", "/web/logs"],
      ]);
      expect(sent.x ?? []).toEqual([]);
      const messages = toastSpy.mock.calls.map((c) =>
        String((c[0] as { message: unknown }).message),
      );
      expect(messages.some((m) => m.includes("/web/ingestion"))).toBe(true);
    });

    it("P7-R13: the By app table says named events use the primary app's rules and marks an app without a settings row built-in rule only", async () => {
      svc.getAppSettings = vi.fn(async (_org: string, app: string) => ({
        data:
          app === "web"
            ? settingsOf(app)
            : settingsOf(app, {
                id: null,
                version: 0,
                createdBy: null,
                createdAt: null,
                updatedBy: null,
                updatedAt: null,
              }),
      }));
      routes = [
        [
          /AS app, COUNT/,
          [
            { app: "web", sessions: 500 },
            { app: "web-eu1", sessions: 200 },
          ],
        ],
        [
          /SELECT dim, /,
          [
            { dim: "web", c1: 150, c2: 60 },
            { dim: "web-eu1", c1: 50, c2: 20 },
          ],
        ],
        ...baseRoutes(),
      ];
      respond();
      await mountFunnels({ apps: "web-eu1", funnel: encodeDef({ ...LOGIN_WEB, b: "app" }) });
      await settle();
      expect(pageText()).toContain("Named events use web's rules");
      const rows = wrapper!.findAll('[data-test^="rum-analytics-funnel-breakdown-row-"]');
      const eu1 = rows.find((r) => r.text().includes("web-eu1"));
      const primary = rows.find((r) => r.text().includes("web") && !r.text().includes("web-eu1"));
      expect(eu1?.text()).toContain("built-in rule only");
      expect(primary?.text()).not.toContain("built-in rule only");
    });

    const PICKER_ROWS = [
      { kind: "p", k: "/web", sessions: 10, at: null },
      { kind: "c", k: "save-btn", sessions: 8, at: "click" },
    ];
    const openPicker = async (pickerRows: Hit[]) => {
      api.seedEvent("web", "Opened logs");
      // The pickers read action_type and error_message only when the stream has them.
      usePerformance().performanceState.data.streams._rumdata = {
        name: "_rumdata",
        schema: {
          usr_email: { name: "usr_email" },
          user_agent_user_agent_family: { name: "b" },
          action_type: { name: "action_type" },
          error_message: { name: "error_message" },
        },
      };
      routes = [
        [
          /substr\(error_message, 1, 120\) AS k/,
          [{ k: "Failed to fetch billing info", sessions: 4 }],
        ],
        [/\bAS at\b/, pickerRows],
        ...baseRoutes(),
      ];
      respond();
      await mountFunnels();
      await setSteps([["p", "/a"]]);
      await openAddStep();
      await settle();
    };
    const rowText = (step: string) => {
      const row = wrapper!.find(`[data-test="rum-analytics-funnel-add-step-${step}"]`);
      return row.exists() ? row.text() : "";
    };

    it("P7-R15: the step list groups Named events, Clicks and custom actions with a custom action tagged Event, and Errors", async () => {
      await openPicker([
        ...PICKER_ROWS,
        { kind: "c", k: "signup_completed", sessions: 5, at: "custom" },
      ]);
      const list = wrapper!.find('[data-test="rum-analytics-funnel-add-step-picker"]').text();
      for (const header of ["Named events", "Clicks and custom actions", "Errors"])
        expect(list).toContain(header);
      expect(list.indexOf("Failed to fetch billing info")).toBeGreaterThan(list.indexOf("Errors"));
      expect(rowText("c:signup_completed")).toContain("Event");
      expect(rowText("c:signup_completed")).toContain("5");
      expect(text("rum-analytics-funnel-suggestion-0")).toContain("save-btn");
      expect(rowText("c:save-btn")).toBe("");
      expect(pageText()).not.toContain("No custom actions in range");
    });

    it("P7-R15: with no custom actions in range the clicks group says why", async () => {
      await openPicker(PICKER_ROWS);
      expect(pageText()).toContain(
        "No custom actions in range. Custom actions come only from users with telemetry on",
      );
    });

    const NOTE = "Uses this app's app filters as of now; re-create it after they change";

    it("P7-R17: Alert me hands the alert form a note that it keeps this app's app filters as of creation", async () => {
      alertCreationDialog.value = null;
      await mountFunnels();
      await setSteps([
        ["p", "/a"],
        ["c", "b"],
      ]);
      await wrapper!.find('[data-test="rum-analytics-funnel-alert-btn"]').trigger("click");
      const prefill = alertCreationDialog.value!.prefill;
      const lines = prefill.warnings.map((w) =>
        String(i18n.global.t(`alerts.prefill.warnings.${w.key}`, w.params ?? {})),
      );
      expect(lines.some((l) => l.includes(NOTE))).toBe(true);
      alertCreationDialog.value = null;
    });

    it("P7-R17: Add to dashboard carries a note that the panel keeps this app's app filters as of creation", async () => {
      await mountFunnels();
      await setSteps([
        ["p", "/a"],
        ["c", "b"],
      ]);
      await wrapper!.find('[data-test="rum-analytics-funnel-add-dashboard-btn"]').trigger("click");
      await flushPromises();
      expect(String(wrapper!.findComponent({ name: "AddToDashboard" }).props("notice"))).toContain(
        NOTE,
      );
    });
  });

  describe("app filters on the Funnels tab", () => {
    const FILTERED = { ...SUMMARY, total_sessions: 650, builtin_kept_sessions: 560 };
    const filtered = () => {
      routes = [[/va_rows/, [FILTERED]], ...baseRoutes()];
      respond();
    };
    const at = (dt: string) => wrapper!.find(`[data-test="${dt}"]`);

    it("the card line lists built-in and saved-rule removals from the page summary", async () => {
      filtered();
      await mountFunnels();
      await setSteps([
        ["p", "/a"],
        ["p", "/b"],
      ]);
      await settle();
      expect(at("rum-analytics-funnel-app-filters-builtin").text()).toBe("Built-in bot rule 90");
      expect(at("rum-analytics-funnel-app-filters-rules").text()).toBe("Saved rules 60");
    });

    it("the rail section says nothing is hidden when the app filters removed nothing", async () => {
      routes = [
        [/va_rows/, [{ ...SUMMARY, total_sessions: 500, builtin_kept_sessions: 500 }]],
        ...baseRoutes(),
      ];
      respond();
      await mountFunnels();
      await setSteps([
        ["p", "/a"],
        ["p", "/b"],
      ]);
      expect(at("rum-analytics-funnel-app-filters-none").exists()).toBe(true);
      expect(at("rum-analytics-funnel-app-filters-builtin").exists()).toBe(false);
    });

    it("Include hidden sessions sets includeExcluded and xall", async () => {
      filtered();
      await mountFunnels();
      await setSteps([
        ["p", "/a"],
        ["p", "/b"],
      ]);
      wrapper!.findComponent({ name: "OSwitch" }).vm.$emit("update:modelValue", true);
      await settle();
      expect(useProductAnalytics().state.includeExcluded).toBe(true);
      expect(router.currentRoute.value.query.xall).toBe("1");
    });

    it("turning the rail switch off clears includeExcluded and drops xall from the URL", async () => {
      filtered();
      await mountFunnels({ xall: "1" });
      await setSteps([
        ["p", "/a"],
        ["p", "/b"],
      ]);
      expect(router.currentRoute.value.query.xall).toBe("1");
      wrapper!.findComponent({ name: "OSwitch" }).vm.$emit("update:modelValue", false);
      await settle();
      expect(useProductAnalytics().state.includeExcluded).toBe(false);
      expect(router.currentRoute.value.query.xall).toBeUndefined();
    });

    it("Edit app filters asks the page to open the drawer", async () => {
      filtered();
      await mountFunnels();
      await setSteps([
        ["p", "/a"],
        ["p", "/b"],
      ]);
      await at("rum-analytics-funnel-app-filters-edit").trigger("click");
      expect(wrapper!.emitted("open-exclusions")).toHaveLength(1);
    });

    it("while hidden sessions are included, synthetic sessions stay listed even when the rule count fails", async () => {
      const { performanceState } = usePerformance();
      performanceState.data.streams._rumdata.schema.session_type = { name: "session_type" };
      let fail = true;
      const row = { ...FILTERED, synthetic_sessions: 7 };
      routes = [
        [
          /va_rows/,
          (sql: string) => {
            if (/\b0 AS xb\b/.test(sql)) return [row];
            if (fail) throw new Error("search failed");
            return [row];
          },
        ],
        ...baseRoutes(),
      ];
      respond();
      await mountFunnels({ xall: "1" });
      await setSteps([
        ["p", "/a"],
        ["p", "/b"],
      ]);
      expect(at("rum-analytics-funnel-app-filters-synthetic").text()).toBe(
        "Synthetic tests 7 · always excluded",
      );
      expect(fail).toBe(true);
    });

    it("an exclusion's removed count comes from its xr column", async () => {
      routes = [
        [/FROM ps LIMIT 1/, [{ c1: 200, c2: 80, seen1: 1, seen2: 1, xr1: 7 }]],
        ...baseRoutes(),
      ];
      respond();
      await mountFunnels();
      const pa = useProductAnalytics();
      pa.funnel.value = {
        steps: [
          { kind: "p", key: "/a" },
          { kind: "p", key: "/b" },
        ],
        unit: "sessions",
        window: "session",
        breakdown: null,
        x: [{ step: { kind: "p", key: "/x" }, a: 1, b: 2 }],
      };
      await settle();
      expect(at("rum-analytics-funnel-exclusion-0-removed").text()).toBe("7 removed at step 2");
      expect(
        at("rum-analytics-funnel-bar-1")
          .find('[data-test="rum-analytics-funnel-bar-removed"]')
          .exists(),
      ).toBe(true);
    });
  });

  describe("phase 2: Filter all steps, Why N?, stored SQL without page scope", () => {
    const at = (dt: string) => wrapper!.find(`[data-test="${dt}"]`);
    const layout = () => wrapper!.findComponent({ name: "FunnelLayoutRail" });
    const twoSteps = async () => {
      await setSteps([
        ["p", "/a"],
        ["p", "/b"],
      ]);
    };
    const withSchema = (fields: string[]) => {
      const { performanceState } = usePerformance();
      performanceState.data.streams._rumdata = {
        name: "_rumdata",
        schema: Object.fromEntries(fields.map((f) => [f, { name: f }])),
      };
    };

    it("refuses any definition change past a link's length, not only an added step", async () => {
      await mountFunnels();
      await twoSteps();
      const pa = useProductAnalytics();
      const before = pa.funnel.value;
      const many = Array.from({ length: 20 }, (_, i) => `${"v".repeat(400)}${i}`);
      layout().vm.$emit("update:def", {
        ...before,
        f: (["geo_info_city", "usr_email", "usr_id"] as const).map((field) => ({
          field,
          op: "in",
          values: many,
        })),
      });
      await settle();
      expect(pa.funnel.value).toBe(before);
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("too long") }),
      );
      layout().vm.$emit("update:def", {
        ...before,
        f: [{ field: "geo_info_city", op: "in", values: ["Pune"] }],
      });
      await settle();
      expect(pa.funnel.value.f).toEqual([{ field: "geo_info_city", op: "in", values: ["Pune"] }]);
    });

    it("a filter applies to the live funnel query", async () => {
      withSchema(["usr_email", "geo_info_country"]);
      await mountFunnels();
      await twoSteps();
      layout().vm.$emit("update:def", {
        ...useProductAnalytics().funnel.value,
        f: [{ field: "geo_info_country", op: "in", values: ["India"] }],
      });
      await settle();
      expect(funnelSqls().at(-1)).toContain(
        "(geo_info_country IS NOT NULL AND geo_info_country IN ('India'))",
      );
    });

    it("the layout's filter-values request runs the value query and hands the rows back", async () => {
      withSchema(["usr_email", "geo_info_country"]);
      routes = [[/SELECT geo_info_country AS v/, [{ v: "India", sessions: 212 }]], ...baseRoutes()];
      respond();
      await mountFunnels();
      await twoSteps();
      expect(layout().props("filterFields")).toEqual(["geo_info_country", "usr_email"]);
      layout().vm.$emit("filter-values", "geo_info_country");
      await settle();
      expect(layout().props("filterValues")).toEqual({
        field: "geo_info_country",
        status: "ok",
        rows: [{ value: "India", sessions: 212 }],
      });
    });

    it("an attribute filter few step-1 sessions carry gets its notice without opening Why N?, and Break down swaps it", async () => {
      const PAY = "context_payment_method";
      withSchema(["usr_email", PAY]);
      routes = [[/AS opened/, [{ opened: 84, kept: 8, carry1: 36 }]], ...baseRoutes()];
      respond();
      await mountFunnels();
      await twoSteps();
      const whySql = () => sqls().filter((q) => q.includes("AS opened"));
      expect(whySql()).toHaveLength(0);
      const pa = useProductAnalytics();
      layout().vm.$emit("update:def", {
        ...pa.funnel.value,
        f: [{ field: PAY, op: "in", values: ["upi"] }],
      });
      await settle();
      await settle();
      expect(whySql()).toHaveLength(1);
      expect(whySql()[0]).toContain("AS carry1");
      expect(layout().props("filterNotice")).toEqual({
        field: PAY,
        kept: 8,
        opened: 84,
        carry: 36,
      });
      layout().vm.$emit("break-down", PAY);
      await settle();
      expect(pa.funnel.value.f).toBeUndefined();
      expect(pa.funnel.value.breakdown).toEqual({ f: PAY });
      expect(analytics.track).toHaveBeenCalledWith("rum_funnel_breakdown_applied", {
        dim: "attribute",
      });
    });

    it("a built-in filter never runs Why N? on its own and gets no notice", async () => {
      withSchema(["usr_email", "geo_info_country"]);
      await mountFunnels();
      await twoSteps();
      layout().vm.$emit("update:def", {
        ...useProductAnalytics().funnel.value,
        f: [{ field: "geo_info_country", op: "in", values: ["India"] }],
      });
      await settle();
      expect(sqls().filter((q) => q.includes("AS opened"))).toHaveLength(0);
      expect(layout().props("filterNotice")).toBeNull();
    });

    it("the step-field sample runs once per funnel on request and hands its fields to the layout", async () => {
      const PAY = "context_payment_method";
      withSchema(["usr_email", PAY, "view_url"]);
      routes = [
        [/PARTITION BY s1 ORDER BY _timestamp DESC/, [{ s1: 0, s2: 1, [PAY]: "card" }]],
        ...baseRoutes(),
      ];
      respond();
      await mountFunnels();
      await twoSteps();
      const sampleSql = () =>
        sqls().filter((q) => q.includes("PARTITION BY s1 ORDER BY _timestamp DESC"));
      expect(sampleSql()).toHaveLength(0);
      expect(layout().props("fieldSampleState")).toBe("idle");
      layout().vm.$emit("load-fields");
      await settle();
      layout().vm.$emit("load-fields");
      await settle();
      expect(sampleSql()).toHaveLength(1);
      expect(sampleSql()[0]).toContain(`"${PAY}"`);
      expect(sampleSql()[0]).not.toContain('view_url"');
      expect(layout().props("fieldSample")).toEqual({
        fields: [{ field: PAY, steps: [2], top: ["card"], more: 0, many: false }],
      });
    });

    it("a step menu's break-down opens the rail's Breakdown picker on that step's fields and pins the pick", async () => {
      const PAY = "context_payment_method";
      withSchema(["usr_email", PAY]);
      routes = [
        [/PARTITION BY s1 ORDER BY _timestamp DESC/, [{ s1: 0, s2: 1, [PAY]: "card" }]],
        ...baseRoutes(),
      ];
      respond();
      await mountFunnels();
      await twoSteps();
      layout().vm.$emit("load-fields");
      layout().vm.$emit("break-down-step", 2);
      await settle();
      const picker = wrapper!
        .find("aside")
        .find('[data-test="rum-analytics-funnel-breakdown-section"]')
        .find('[data-test="rum-analytics-funnel-field-picker"]');
      expect(picker.text()).toContain("On step 2 (1)");
      await wrapper!
        .find(`[data-test="rum-analytics-funnel-field-picker-field-${PAY}"]`)
        .trigger("click");
      await settle();
      expect(useProductAnalytics().funnel.value.breakdown).toEqual({ f: PAY, s: 2 });
    });

    it("a step menu's break-down expands a collapsed rail first, then opens the picker on that step", async () => {
      const PAY = "context_payment_method";
      withSchema(["usr_email", PAY]);
      routes = [
        [/PARTITION BY s1 ORDER BY _timestamp DESC/, [{ s1: 0, s2: 1, [PAY]: "card" }]],
        ...baseRoutes(),
      ];
      respond();
      window.localStorage.setItem("o2.rum.analytics.funnelRailCollapsed", "1");
      await mountFunnels();
      await twoSteps();
      const toggle = () => wrapper!.find('[data-test="rum-analytics-funnel-rail-collapse-btn"]');
      expect(toggle().attributes("aria-expanded")).toBe("false");
      layout().vm.$emit("load-fields");
      layout().vm.$emit("break-down-step", 2);
      await settle();
      expect(toggle().attributes("aria-expanded")).toBe("true");
      const section = wrapper!
        .find("aside")
        .find('[data-test="rum-analytics-funnel-breakdown-section"]');
      expect(section.find('[data-test="rum-analytics-funnel-field-picker"]').text()).toContain(
        "On step 2 (1)",
      );
    });

    it("Why N? runs its own query only when opened, and its lines add up to the entry count", async () => {
      routes = [
        [
          /va_rows/,
          [{ ...SUMMARY, total_sessions: 600, builtin_kept_sessions: 520, sessions: 500 }],
        ],
        [/AS opened/, [{ opened: 230, kept: 200 }]],
        ...baseRoutes(),
      ];
      respond();
      await mountFunnels();
      await twoSteps();
      const whySql = () => sqls().filter((q) => q.includes("AS opened"));
      expect(whySql()).toHaveLength(0);
      const why = wrapper!.findComponent({ name: "WhyEnteredPopover" });
      expect(at("rum-analytics-funnel-why-btn").text()).toBe("Why 200?");
      why.vm.$emit("open", true);
      await settle();
      expect(whySql()).toHaveLength(1);
      const lines = why.props("lines") as { lines: { id: string; count: number }[] };
      expect(lines.lines.map((l) => [l.id, l.count])).toEqual([
        ["app", 600],
        ["synthetic", 0],
        ["bots", 80],
        ["appFilters", 20],
        ["step1", 270],
        ["entered", 200],
      ]);
      expect(why.props("estimated")).toBe(false);
    });

    it("while Why N? is open, edits rerun its query once they settle, not per keystroke", async () => {
      routes = [[/AS opened/, [{ opened: 230, kept: 200 }]], ...baseRoutes()];
      respond();
      await mountFunnels();
      await twoSteps();
      const whySql = () => sqls().filter((q) => q.includes("AS opened"));
      wrapper!.findComponent({ name: "WhyEnteredPopover" }).vm.$emit("open", true);
      await settle();
      expect(whySql()).toHaveLength(1);
      const pa = useProductAnalytics();
      // On the wall clock, a keystroke's render under CI load can outlast the 300 ms debounce.
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      for (const v of ["a", "ab", "abc"]) {
        pa.funnel.value = {
          ...pa.funnel.value,
          f: [{ field: "usr_email", op: "in", values: [v] }],
        };
        await flushPromises();
      }
      expect(whySql()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(350);
      await flushPromises();
      expect(whySql()).toHaveLength(2);
      expect(whySql()[1]).toContain("'abc'");
    });

    it("Why N? is not offered while the funnel counts users", async () => {
      await mountFunnels();
      await twoSteps();
      expect(wrapper!.findComponent({ name: "WhyEnteredPopover" }).exists()).toBe(true);
      useProductAnalytics().funnel.value = { ...useProductAnalytics().funnel.value, unit: "users" };
      await settle();
      expect(wrapper!.findComponent({ name: "WhyEnteredPopover" }).exists()).toBe(false);
    });

    it("stored SQL and the dashboard panel leave out the page's env, while the live funnel keeps it", async () => {
      withSchema(["usr_email", "env"]);
      await mountFunnels();
      await twoSteps();
      const compile = wrapper!.findComponent({ name: "SavedFunnelBar" }).props("compileSql") as (
        d: unknown,
      ) => string;
      const plain = compile(useProductAnalytics().funnel.value);
      useProductAnalytics().setScope({ env: ["prod"] });
      await settle();
      expect(funnelSqls().at(-1)).toContain("env IN ('prod')");
      expect(compile(useProductAnalytics().funnel.value)).toBe(plain);
      expect(plain).not.toContain("env IN");
      await at("rum-analytics-funnel-add-dashboard-btn").trigger("click");
      await flushPromises();
      const panels = wrapper!.findComponent({ name: "AddToDashboard" }).props("panels") as {
        queries: { query: string }[];
      }[];
      expect(panels[0].queries[0].query).not.toContain("env IN");
    });
  });

  describe("toolbar and rail: count, window, breakdown section, headline badges", () => {
    const at = (dt: string) => wrapper!.find(`[data-test="${dt}"]`);
    const controls = () => at("rum-analytics-funnel-toolbar-controls");
    const badge = (dt: string) =>
      wrapper!.findAllComponents(OBadge).find((b) => b.attributes("data-test") === dt);
    const threeSteps = async () => {
      await setSteps([
        ["p", "/a"],
        ["c", "b"],
        ["p", "/c"],
      ]);
    };
    const patch = async (d: Record<string, unknown>) => {
      const pa = useProductAnalytics();
      pa.funnel.value = { ...pa.funnel.value, ...d };
      await settle();
    };
    const COLLAPSED_KEY = "o2.rum.analytics.funnelRailCollapsed";
    const BREAKDOWN_SECTION = '[data-test="rum-analytics-funnel-breakdown-section"]';
    const follows = (a: Element, b: Element) =>
      !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

    it("reads View as and Count by, with Compare to pushed to the end; Sessions has no window control", async () => {
      await mountFunnels();
      await threeSteps();
      const row = controls();
      expect(row.text()).toContain("View as");
      expect(row.text()).toContain("Count by");
      expect(at("rum-analytics-funnel-window-select").exists()).toBe(false);
      expect(at("rum-analytics-funnel-window-fixed").exists()).toBe(false);
      expect(row.text()).not.toContain("Same session");
      expect(row.text()).not.toContain("who finish steps in");
      const compare = row.find('[data-test="rum-analytics-funnel-compare"]');
      expect(compare.classes()).toContain("ms-auto");
      expect(row.element.lastElementChild).toBe(compare.element);
    });

    it("Visitors adds who finish steps in after Count by, its menu naming what each clock starts from", async () => {
      await mountFunnels();
      await threeSteps();
      await at("rum-analytics-funnel-count-by-users").trigger("click");
      await settle();
      expect(controls().text()).toContain("who finish steps in");
      const select = wrapper!.findComponent('[data-test="rum-analytics-funnel-window-select"]');
      expect(select.exists()).toBe(true);
      expect(follows(at("rum-analytics-funnel-count-by").element, select.element)).toBe(true);
      const options = select.props("options") as { label: string; value: string }[];
      expect(options.map((o) => [String(o.label), o.value])).toEqual([
        ["the same session · one visit", "session"],
        ["1 hour · of step 1", "1h"],
        ["1 day · of step 1", "1d"],
        ["7 days · of step 1", "7d"],
      ]);
    });

    it("who finish steps in and Compare to are plain menus their labels focus, both narrow", async () => {
      await mountFunnels();
      await threeSteps();
      await at("rum-analytics-funnel-count-by-users").trigger("click");
      await settle();
      expectLabelFocusesSelect("rum-analytics-funnel-window-select", "who finish steps in");
      expectLabelFocusesSelect("rum-analytics-funnel-compare-select", "Compare to");
      const window = wrapper!.findComponent('[data-test="rum-analytics-funnel-window-select"]');
      expect(window.props("width")).toBe("sm");
    });

    it("the who finish steps in trigger shows a short window while its menu keeps the long labels", async () => {
      await mountFunnels();
      await threeSteps();
      await patch({ unit: "users", window: "session" });
      const select = wrapper!.findComponent('[data-test="rum-analytics-funnel-window-select"]');
      const trigger = () => at("rum-analytics-funnel-window-select-trigger").text().trim();
      expect(select.props("width")).toBe("sm");
      expect(trigger()).toBe("the same session");
      await patch({ window: "1d" });
      expect(trigger()).toBe("1 day");
      const labels = (select.props("options") as { label: string }[]).map((o) => String(o.label));
      expect(labels).toContain("the same session · one visit");
      expect(labels).toContain("1 day · of step 1");
    });

    it("Breakdown is the rail's first section, not a toolbar control, and its + sets the breakdown", async () => {
      await mountFunnels();
      await threeSteps();
      expect(controls().find('[data-test="rum-analytics-funnel-breakdown-select"]').exists()).toBe(
        false,
      );
      expect(controls().find(BREAKDOWN_SECTION).exists()).toBe(false);
      const aside = wrapper!.find("aside");
      const section = aside.find(BREAKDOWN_SECTION);
      expect(section.exists()).toBe(true);
      expect(
        follows(
          section.element,
          aside.find('[data-test="rum-analytics-funnel-filter-all"]').element,
        ),
      ).toBe(true);
      await section.find('[data-test="rum-analytics-funnel-add-breakdown-btn"]').trigger("click");
      await settle();
      await section
        .find('[data-test="rum-analytics-funnel-field-picker-dim-browser"]')
        .trigger("click");
      await settle();
      expect(useProductAnalytics().funnel.value.breakdown).toBe("browser");
      expect(aside.find('[data-test="rum-analytics-funnel-breakdown-chip"]').text()).toContain(
        "Browser",
      );
    });

    it("the Sessions headline shows count, median and p90 as badges, then Why N?", async () => {
      await mountFunnels();
      await threeSteps();
      const ids = [
        "rum-analytics-funnel-overall-count",
        "rum-analytics-funnel-overall-median",
        "rum-analytics-funnel-overall-p90",
      ];
      for (const id of ids) {
        expect(badge(id)?.props("variant")).toBe("default-soft");
        expect(badge(id)?.props("size")).toBe("sm");
      }
      expect(text("rum-analytics-funnel-overall-count")).toBe("40 of 200 sessions");
      expect(at("rum-analytics-funnel-overall-window").exists()).toBe(false);
      expect(at("rum-analytics-funnel-overall-breakdown").exists()).toBe(false);
      const order = at("rum-analytics-funnel-overall")
        .findAll("[data-test]")
        .map((e) => e.attributes("data-test"))
        .filter((id) => [...ids, "rum-analytics-funnel-why-btn"].includes(id!));
      expect(order).toEqual([...ids, "rum-analytics-funnel-why-btn"]);
    });

    it("Visitors with a window adds within 1 day of step 1, and the same-session window adds none", async () => {
      await mountFunnels();
      await threeSteps();
      await patch({ unit: "users", window: "1d" });
      expect(badge("rum-analytics-funnel-overall-window")?.props("variant")).toBe("default-soft");
      expect(text("rum-analytics-funnel-overall-window")).toBe("within 1 day of step 1");
      expect(
        follows(
          at("rum-analytics-funnel-overall-count").element,
          at("rum-analytics-funnel-overall-window").element,
        ),
      ).toBe(true);
      expect(at("rum-analytics-funnel-why-btn").exists()).toBe(false);
      await patch({ window: "session" });
      expect(at("rum-analytics-funnel-overall-window").exists()).toBe(false);
    });

    it("a breakdown adds a clickable by-field badge tied to the rail, and drops median and p90", async () => {
      await mountFunnels();
      await threeSteps();
      await patch({ breakdown: "browser" });
      const by = badge("rum-analytics-funnel-overall-breakdown")!;
      expect(by).toBeDefined();
      expect(by.text()).toBe("by Browser");
      expect(by.props("clickable")).toBe(true);
      expect(by.props("variant")).toBe("primary-soft");
      expect(by.element.tagName).toBe("BUTTON");
      expect(by.attributes("aria-expanded")).toBe("true");
      expect(at("rum-analytics-funnel-overall-median").exists()).toBe(false);
      expect(at("rum-analytics-funnel-overall-p90").exists()).toBe(false);
      await at("rum-analytics-funnel-rail-collapse-btn").trigger("click");
      expect(at("rum-analytics-funnel-overall-breakdown").attributes("aria-expanded")).toBe(
        "false",
      );
    });

    it("the by-field badge expands a collapsed rail and moves focus to the Breakdown section", async () => {
      window.localStorage.setItem(COLLAPSED_KEY, "1");
      await mountFunnels();
      await threeSteps();
      await patch({ breakdown: "browser" });
      const toggle = () => at("rum-analytics-funnel-rail-collapse-btn");
      expect(toggle().attributes("aria-expanded")).toBe("false");
      await at("rum-analytics-funnel-overall-breakdown").trigger("click");
      await settle();
      expect(toggle().attributes("aria-expanded")).toBe("true");
      expect(at("rum-analytics-funnel-overall-breakdown").attributes("aria-expanded")).toBe("true");
      const section = wrapper!.find("aside").find(BREAKDOWN_SECTION).element;
      expect(section.contains(document.activeElement)).toBe(true);
    });

    it("the by-field badge on a collapsed rail focuses the breakdown chip with a visible focus ring", async () => {
      window.localStorage.setItem(COLLAPSED_KEY, "1");
      await mountFunnels();
      await threeSteps();
      await patch({ breakdown: "browser" });
      const focus = vi.spyOn(HTMLElement.prototype, "focus");
      try {
        await at("rum-analytics-funnel-overall-breakdown").trigger("click");
        await settle();
        const chip = wrapper!.find('[data-test="rum-analytics-funnel-breakdown-chip"]').element;
        expect(document.activeElement).toBe(chip);
        const onChip = focus.mock.calls.filter((_, i) => focus.mock.contexts[i] === chip);
        expect(onChip.length).toBeGreaterThan(0);
        expect(onChip.at(-1)).toEqual([{ focusVisible: true }]);
      } finally {
        focus.mockRestore();
      }
    });

    it("the by-field badge on an expanded rail keeps it expanded and moves focus to the Breakdown section", async () => {
      await mountFunnels();
      await threeSteps();
      await patch({ breakdown: "browser" });
      const toggle = () => at("rum-analytics-funnel-rail-collapse-btn");
      expect(toggle().attributes("aria-expanded")).toBe("true");
      await at("rum-analytics-funnel-overall-breakdown").trigger("click");
      await settle();
      expect(toggle().attributes("aria-expanded")).toBe("true");
      expect(at("rum-analytics-funnel-overall-breakdown").attributes("aria-expanded")).toBe("true");
      const section = wrapper!.find("aside").find(BREAKDOWN_SECTION).element;
      expect(section.contains(document.activeElement)).toBe(true);
    });

    it("the by-field badge still shows in Trend view", async () => {
      await mountFunnels();
      await threeSteps();
      await patch({ breakdown: "browser" });
      await at("rum-analytics-funnel-view-trend").trigger("click");
      await settle();
      expect(router.currentRoute.value.query.fv).toBe("trend");
      expect(text("rum-analytics-funnel-overall-breakdown")).toBe("by Browser");
    });

    it("orders the badges count, window, breakdown, change for Visitors with a window, a breakdown and compare", async () => {
      await mountFunnels({ fc: "prev" });
      await threeSteps();
      await patch({ unit: "users", window: "1d", breakdown: "browser" });
      const ids = ["count", "window", "breakdown", "change"].map(
        (k) => `rum-analytics-funnel-overall-${k}`,
      );
      const order = at("rum-analytics-funnel-overall")
        .findAll("[data-test]")
        .map((e) => e.attributes("data-test"))
        .filter((id) => ids.includes(id!));
      expect(order).toEqual(ids);
    });

    it("the by-field badge and a step menu's break-down scroll the Breakdown section into view", async () => {
      const scroll = vi.fn();
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
        configurable: true,
        value: scroll,
      });
      try {
        await mountFunnels();
        await threeSteps();
        await patch({ breakdown: "browser" });
        const section = () => wrapper!.find("aside").find(BREAKDOWN_SECTION).element;
        await at("rum-analytics-funnel-overall-breakdown").trigger("click");
        await settle();
        expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
        expect(scroll.mock.contexts.at(-1)).toBe(section());
        scroll.mockClear();
        wrapper!.findComponent({ name: "FunnelLayoutRail" }).vm.$emit("break-down-step", 2);
        await settle();
        expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
        expect(scroll.mock.contexts.at(-1)).toBe(section());
      } finally {
        delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      }
    });

    it("shows no breakdown values line above the steps table", async () => {
      await mountFunnels();
      await threeSteps();
      await patch({ breakdown: "browser" });
      expect(text("rum-analytics-funnel-breakdown-row-0")).toContain("Chrome");
      expect(at("rum-analytics-funnel-breakdown-summary").exists()).toBe(false);
      expect(wrapper!.text()).not.toMatch(/Chrome 40\.0%\s*·\s*Firefox/);
    });
  });

  describe("compare to the previous period (P1-11)", () => {
    const isFunnel = (sql: string) => /FROM (ps|pu) LIMIT 1|SELECT dim, /.test(sql);
    type Call = { sql: string; start_time: number; end_time: number };
    const calls = (): Call[] =>
      vi.mocked(searchService.search).mock.calls.map((c) => c[0].query.query as Call);
    const prevCalls = () => {
      const cur = useProductAnalytics().range.value!;
      return calls().filter((q) => isFunnel(q.sql) && q.end_time <= cur.startUs);
    };

    // The previous window answers with its own numbers; everything else goes to the shared routes.
    const answerPrevious = (prev: (sql: string, q: Call) => Hit[] | Promise<Hit[]>) => {
      const base = vi.mocked(searchService.search).getMockImplementation()!;
      vi.mocked(searchService.search).mockImplementation((async (args: {
        query: { query: Call };
      }) => {
        const q = args.query.query;
        const cur = useProductAnalytics().range.value;
        if (cur && q.end_time <= cur.startUs && isFunnel(q.sql)) {
          return { data: { hits: await prev(q.sql, q) } };
        }
        return base(args as never);
      }) as never);
    };

    const prevHit = (counts: number[]) => (sql: string) => {
      const n = (sql.match(/AS m\d+/g) ?? []).length;
      return [
        Object.fromEntries(
          counts.slice(0, n).flatMap((c, i) => [
            [`c${i + 1}`, c],
            [`seen${i + 1}`, c],
          ]),
        ),
      ];
    };

    const DAY_US = 86_400_000_000;
    const COMPARE = "rum-analytics-funnel-compare-select";
    const compareSelect = () => wrapper!.findComponent(`[data-test="${COMPARE}"]`);
    const pickCompare = async (v: string) => {
      compareSelect().vm.$emit("update:modelValue", v);
      await settle();
    };
    const turnOn = () => pickCompare("prev");
    const turnOff = () => pickCompare("off");
    const compareOptions = () =>
      (
        compareSelect().props("options") as { label: unknown; value: string; disabled?: boolean }[]
      ).map((o) => ({ label: String(o.label), value: o.value, disabled: !!o.disabled }));
    const shifted = (byUs: number) => {
      const cur = useProductAnalytics().range.value!;
      return formatWindow({ startUs: cur.startUs - byUs, endUs: cur.endUs - byUs }, "UTC");
    };
    const colTip = (id: string) =>
      wrapper!
        .find(`[data-test="rum-analytics-funnel-col-${id}"] [aria-label]`)
        .attributes("aria-label");

    const threeSteps = [
      ["p", "/a"],
      ["c", "b"],
      ["p", "/c"],
    ];

    it("runs the same funnel over the window before and never changes this period's numbers", async () => {
      answerPrevious(prevHit([100, 60, 30]));
      await mountFunnels();
      await setSteps(threeSteps);
      const before = {
        counts: [0, 1, 2].map((i) => text(`rum-analytics-funnel-step-${i}-count`)),
        overall: text("rum-analytics-funnel-overall"),
        funnelRuns: calls().filter((q) => isFunnel(q.sql)).length,
      };
      const current = calls()
        .filter((q) => isFunnel(q.sql))
        .at(-1)!;
      await turnOn();
      expect(router.currentRoute.value.query.fc).toBe("prev");
      expect(calls().filter((q) => isFunnel(q.sql))).toHaveLength(before.funnelRuns + 1);
      const prev = prevCalls();
      expect(prev).toHaveLength(1);
      expect(prev[0].sql).toBe(current.sql);
      expect(prev[0].start_time).toBe(current.start_time - (current.end_time - current.start_time));
      expect([0, 1, 2].map((i) => text(`rum-analytics-funnel-step-${i}-count`))).toEqual(
        before.counts,
      );
      expect(text("rum-analytics-funnel-overall")).toContain(before.overall.split(" ")[0]);
      expect(text("rum-analytics-funnel-overall")).toContain("20.0%");
      expect(text("rum-analytics-funnel-step-1-prev-count")).toBe("vs 60");
      expect(text("rum-analytics-funnel-step-1-prev-rate")).toBe("60.0%");
      expect(text("rum-analytics-funnel-step-1-change")).toContain("▼ 20.0 pts");
      expect(text("rum-analytics-funnel-step-0-change")).toBe("—");
      expect(text("rum-analytics-funnel-overall-change")).toContain("vs 30.0% in");
      await turnOff();
      expect(useProductAnalytics().funnelCompare.value).toBeNull();
      expect(router.currentRoute.value.query.fc).toBeUndefined();
      expect([0, 1, 2].map((i) => text(`rum-analytics-funnel-step-${i}-count`))).toEqual(
        before.counts,
      );
      expect(calls().filter((q) => isFunnel(q.sql))).toHaveLength(before.funnelRuns + 1);
    });

    it("splits the step-to-step column under a group header and labels drop-offs with both periods", async () => {
      answerPrevious(prevHit([100, 60, 30]));
      await mountFunnels({ fc: "prev" });
      await setSteps(threeSteps);
      const header = wrapper!.find('[data-test="rum-analytics-funnel-steps-header"]');
      expect(header.findAll("[data-test^=rum-analytics-funnel-col-]").map((c) => c.text())).toEqual(
        [
          "Conversion from previous step",
          "Step",
          "Sessions",
          "This period",
          "Previous period",
          "Change (pts)",
          "Time from step 1",
          "Conversion from step 1",
        ],
      );
      expect(
        wrapper!
          .find('[data-test="rum-analytics-funnel-col-change"] [aria-label]')
          .attributes("aria-label"),
      ).toBe("Change in percentage points, in conversion from the step above.");
      expect(text("rum-analytics-funnel-dropoff-0")).toBe(
        "60.0% dropped (120) vs 40.0% (40) previous period",
      );
      expect(wrapper!.find('[data-test="rum-analytics-funnel-bar-previous"]').exists()).toBe(true);
      // The previous run is enqueued after the current one, so it is the last funnel search.
      const funnelRuns = calls().filter((q) => isFunnel(q.sql));
      expect(funnelRuns.at(-1)!.end_time).toBe(useProductAnalytics().range.value!.startUs);
      expect(funnelRuns.at(-2)!.end_time).toBe(useProductAnalytics().range.value!.endUs);
    });

    it.each([
      ["down", [100, 60, 30], "error-soft"],
      ["up", [100, 60, 10], "success-soft"],
      ["low volume", [10, 6, 3], "default-soft"],
    ] as const)(
      "the headline change is a badge toned by its direction (%s)",
      async (kind, counts, tone) => {
        answerPrevious(prevHit([...counts]));
        await mountFunnels({ fc: "prev" });
        await setSteps(threeSteps);
        const change = wrapper!
          .findAllComponents(OBadge)
          .find((b) => b.attributes("data-test") === "rum-analytics-funnel-overall-change");
        expect(change?.props("variant")).toBe(tone);
        expect(change?.props("size")).toBe("sm");
        if (kind === "low volume") expect(change!.text()).toMatch(/low volume/i);
      },
    );

    it("the headline change badge keeps its ±CI tooltip", async () => {
      answerPrevious(prevHit([100, 60, 30]));
      await mountFunnels({ fc: "prev" });
      await setSteps(threeSteps);
      const headline = wrapper!.find('[data-test="rum-analytics-funnel-overall"]').element;
      const change = wrapper!.find('[data-test="rum-analytics-funnel-overall-change"]');
      expect(change.exists()).toBe(true);
      const tips = wrapper!
        .findAllComponents(OTooltip)
        .filter((t) => headline.contains(t.element))
        .map((t) => String(t.props("content")));
      expect(tips.some((c) => /95% interval: ±/.test(c))).toBe(true);
    });

    it("puts no plain range text between the headline badges", async () => {
      answerPrevious(prevHit([100, 60, 30]));
      await mountFunnels({ fc: "prev" });
      await setSteps(threeSteps);
      const headline = wrapper!.find('[data-test="rum-analytics-funnel-overall"]');
      expect(headline.find('[data-test="rum-analytics-funnel-overall-change"]').exists()).toBe(
        true,
      );
      expect(headline.find('[data-test="rum-analytics-funnel-overall-range"]').exists()).toBe(
        false,
      );
      expect(headline.text()).not.toContain(`· ${shifted(0)}`);
    });

    it("a one-step funnel shows no range and no change in the headline", async () => {
      answerPrevious(prevHit([100]));
      await mountFunnels({ fc: "prev" });
      await setSteps([["p", "/a"]]);
      expect(wrapper!.find('[data-test="rum-analytics-funnel-overall-range"]').exists()).toBe(
        false,
      );
      expect(wrapper!.find('[data-test="rum-analytics-funnel-overall-change"]').exists()).toBe(
        false,
      );
    });

    it("a funnel with no steps keeps the compare-off layout", async () => {
      await mountFunnels({ fc: "prev" });
      expect(useProductAnalytics().funnelCompare.value).toBe("prev");
      expect(wrapper!.find('[data-test="rum-analytics-funnel-col-previous-period"]').exists()).toBe(
        false,
      );
      expect(wrapper!.find('[data-test="rum-analytics-funnel-overall-change"]').exists()).toBe(
        false,
      );
      expect(prevCalls()).toHaveLength(0);
    });

    it("an empty previous period says so in words and shows dashes, not 0% or 100%", async () => {
      answerPrevious(prevHit([0, 0, 0]));
      await mountFunnels({ fc: "prev" });
      await setSteps(threeSteps);
      expect(text("rum-analytics-funnel-compare-empty")).toMatch(
        /^No sessions in .+ to compare with$/,
      );
      expect(text("rum-analytics-funnel-step-1-prev-rate")).toBe("—");
      expect(text("rum-analytics-funnel-step-1-change")).toBe("—");
      expect(wrapper!.find('[data-test="rum-analytics-funnel-step-1-prev-count"]').exists()).toBe(
        false,
      );
      expect(text("rum-analytics-funnel-dropoff-0")).toBe("120 dropped (60.0%)");
      expect(wrapper!.find('[data-test="rum-analytics-funnel-overall-change"]').exists()).toBe(
        false,
      );
    });

    it("a failed previous run blanks only the compare cells", async () => {
      answerPrevious(() =>
        Promise.reject(Object.assign(new Error("boom"), { response: { status: 500 } })),
      );
      await mountFunnels({ fc: "prev" });
      await setSteps(threeSteps);
      expect(text("rum-analytics-funnel-step-1-count")).toBe("80");
      expect(text("rum-analytics-funnel-step-1-prev-rate")).toBe("—");
      expect(text("rum-analytics-funnel-step-1-change")).toBe("—");
      expect(text("rum-analytics-funnel-dropoff-0")).toBe("120 dropped (60.0%)");
    });

    it("is offered only up to 31 days and stays on across a range change", async () => {
      answerPrevious(prevHit([100, 60, 30]));
      await mountFunnels({ fc: "prev", period: "60d" });
      await setSteps(threeSteps);
      expect(compareSelect().props("disabled")).toBe(true);
      const trigger = wrapper!.find(`[data-test="${COMPARE}-trigger"]`).text().trim();
      expect(trigger).toBe("Previous period");
      expect(trigger).not.toMatch(/·|overlaps this range|same as previous period/);
      const tips = wrapper!
        .find('[data-test="rum-analytics-funnel-compare"]')
        .findAllComponents(OTooltip)
        .map((t) => String(t.props("content")));
      expect(tips).toContain(
        "Compare works on ranges up to 31 days. Pick a shorter range to compare.",
      );
      expect(prevCalls()).toHaveLength(0);
      useProductAnalytics().setScope({
        datetime: { valueType: "relative", relativeTimePeriod: "7d", startTime: 0, endTime: 0 },
      });
      await settle();
      expect(compareSelect().props("disabled")).toBeFalsy();
      expect(useProductAnalytics().funnelCompare.value).toBe("prev");
      expect(prevCalls()).toHaveLength(1);
      expect(text("rum-analytics-funnel-overall-change")).toContain("vs 30.0% in");
    });

    it("is one labelled Compare to select, Off by default, replacing the switch and its vs text", async () => {
      await mountFunnels();
      await setSteps(threeSteps);
      const wrap = wrapper!.find('[data-test="rum-analytics-funnel-compare"]');
      expect(wrap.find(`[data-test="${COMPARE}"]`).exists()).toBe(true);
      const id = compareSelect().props("id") as string;
      expect(id).toBeTruthy();
      expect(wrap.find(`label[for="${id}"]`).text()).toBe("Compare to");
      expect(compareSelect().props("modelValue")).toBe("off");
      expect(wrapper!.find('[data-test="rum-analytics-funnel-compare-switch"]').exists()).toBe(
        false,
      );
      expect(wrapper!.find('[data-test="rum-analytics-funnel-compare-vs"]').exists()).toBe(false);
      expect(compareOptions().map((o) => o.value)).toEqual(["off", "prev", "1h", "1d", "1w"]);
      expect(compareOptions()[0]).toEqual({ label: "Off", value: "off", disabled: false });
    });

    it("the Compare to trigger names only the mode, while its menu options keep their dates", async () => {
      answerPrevious(prevHit([100, 60, 30]));
      await mountFunnels({ period: "1d" });
      await setSteps(threeSteps);
      const trigger = () => wrapper!.find(`[data-test="${COMPARE}-trigger"]`);
      expect(compareSelect().props("width")).toBe("sm");
      expect(trigger().text().trim()).toBe("Off");
      await pickCompare("prev");
      const range = useProductAnalytics().range.value!;
      const prevDates = shifted(range.endUs - range.startUs);
      expect(trigger().text().trim()).toBe("Previous period");
      expect(compareOptions()[1].label).toContain(prevDates);
      await pickCompare("1w");
      expect(trigger().text().trim()).toBe("1 week ago");
      expect(trigger().text()).not.toContain(shifted(7 * DAY_US));
      expect(compareOptions()[4].label).toContain(shifted(7 * DAY_US));
    });

    it("on a 7-day range offers only Previous period, with its dates; the offsets say why they are greyed", async () => {
      await mountFunnels();
      await setSteps(threeSteps);
      const range = useProductAnalytics().range.value!;
      const [, prev, h, d, w] = compareOptions();
      expect(prev.disabled).toBe(false);
      expect(prev.label).toContain("Previous period");
      expect(prev.label).toContain(shifted(range.endUs - range.startUs));
      expect(h).toMatchObject({ disabled: true });
      expect(h.label).toContain("1 hour ago");
      expect(h.label).toContain("overlaps this range");
      expect(d).toMatchObject({ disabled: true });
      expect(d.label).toContain("1 day ago");
      expect(d.label).toContain("overlaps this range");
      expect(w).toMatchObject({ disabled: true });
      expect(w.label).toContain("1 week ago");
      expect(w.label).toContain("same as previous period");
    });

    it("on a 1-day range offers 1 week ago with its dates, greys 1 day ago as the previous period", async () => {
      await mountFunnels({ period: "1d" });
      await setSteps(threeSteps);
      const [, prev, h, d, w] = compareOptions();
      expect(prev.disabled).toBe(false);
      expect(h.disabled).toBe(true);
      expect(h.label).toContain("overlaps this range");
      expect(d.disabled).toBe(true);
      expect(d.label).toContain("same as previous period");
      expect(w.disabled).toBe(false);
      expect(w.label).toContain("1 week ago");
      expect(w.label).toContain(shifted(7 * DAY_US));
      expect(w.label).not.toContain("overlaps this range");
    });

    it("1 week ago runs the funnel a week back and names that period in the headline and the table", async () => {
      answerPrevious(prevHit([100, 60, 30]));
      await mountFunnels({ period: "1d" });
      await setSteps(threeSteps);
      await pickCompare("1w");
      expect(router.currentRoute.value.query.fc).toBe("1w");
      expect(compareSelect().props("modelValue")).toBe("1w");
      const cur = useProductAnalytics().range.value!;
      const prev = prevCalls();
      expect(prev).toHaveLength(1);
      expect(prev[0].start_time).toBe(cur.startUs - 7 * DAY_US);
      expect(prev[0].end_time).toBe(cur.endUs - 7 * DAY_US);
      const change = text("rum-analytics-funnel-overall-change");
      expect(change).toContain("30.0%");
      expect(change).toContain("1 week ago");
      expect(change).toContain(shifted(7 * DAY_US));
      expect(text("rum-analytics-funnel-col-previous-period")).toBe("1 week ago");
      expect(text("rum-analytics-funnel-step-1-prev-rate")).toBe("60.0%");
    });

    it("switching the mode reruns the previous funnel for the new window", async () => {
      answerPrevious((sql, q) => {
        const cur = useProductAnalytics().range.value!;
        return prevHit(q.end_time === cur.startUs ? [100, 60, 30] : [100, 90, 80])(sql);
      });
      await mountFunnels({ period: "1d" });
      await setSteps(threeSteps);
      await pickCompare("prev");
      expect(text("rum-analytics-funnel-overall-change")).toContain("vs 30.0%");
      await pickCompare("1w");
      expect(prevCalls()).toHaveLength(2);
      expect(text("rum-analytics-funnel-overall-change")).toContain("80.0%");
      expect(text("rum-analytics-funnel-step-2-prev-rate")).toBe("88.9%");
      await pickCompare("prev");
      expect(text("rum-analytics-funnel-overall-change")).toContain("vs 30.0%");
      expect(text("rum-analytics-funnel-step-2-prev-rate")).toBe("50.0%");
    });

    it("a range the offset no longer fits compares with the previous period and keeps fc, so going back restores it", async () => {
      answerPrevious(prevHit([100, 60, 30]));
      await mountFunnels({ fc: "1w", period: "1d" });
      await setSteps(threeSteps);
      const setPeriod = async (p: string) => {
        useProductAnalytics().setScope({
          datetime: { valueType: "relative", relativeTimePeriod: p, startTime: 0, endTime: 0 },
        });
        await settle();
      };
      const last = () => prevCalls().at(-1)!;
      expect(last().end_time).toBe(useProductAnalytics().range.value!.endUs - 7 * DAY_US);
      await setPeriod("7d");
      expect(router.currentRoute.value.query.fc).toBe("1w");
      expect(useProductAnalytics().funnelCompare.value).toBe("1w");
      expect(compareSelect().props("modelValue")).toBe("prev");
      expect(wrapper!.find(`[data-test="${COMPARE}-trigger"]`).text().trim()).toBe(
        "Previous period",
      );
      expect(last().end_time).toBe(useProductAnalytics().range.value!.startUs);
      expect(text("rum-analytics-funnel-col-previous-period")).toBe("Previous period");
      await setPeriod("1d");
      expect(compareSelect().props("modelValue")).toBe("1w");
      expect(last().end_time).toBe(useProductAnalytics().range.value!.endUs - 7 * DAY_US);
      expect(text("rum-analytics-funnel-col-previous-period")).toBe("1 week ago");
    });

    it("picking Previous period while a remembered offset falls back to it writes fc=prev", async () => {
      answerPrevious(prevHit([100, 60, 30]));
      await mountFunnels({ fc: "1d" });
      await setSteps(threeSteps);
      expect(compareSelect().props("modelValue")).toBe("prev");
      await pickCompare("prev");
      expect(useProductAnalytics().funnelCompare.value).toBe("prev");
      expect(router.currentRoute.value.query.fc).toBe("prev");
    });

    it("re-picking Previous period while a remembered offset already falls back to it starts no new previous run", async () => {
      answerPrevious(prevHit([100, 60, 30]));
      await mountFunnels({ fc: "1d" });
      await setSteps(threeSteps);
      expect(prevCalls()).toHaveLength(1);
      await pickCompare("prev");
      expect(router.currentRoute.value.query.fc).toBe("prev");
      expect(prevCalls()).toHaveLength(1);
      expect(text("rum-analytics-funnel-overall-change")).toContain("vs 30.0% in");
    });

    it("has no legend row above the steps table; the step-1 column tooltip explains the bars while comparing", async () => {
      answerPrevious(prevHit([100, 60, 30]));
      await mountFunnels();
      await setSteps(threeSteps);
      expect(colTip("of-first")).toBe(
        "Share of step 1 that reached this step. Hatched part: removed by exclusion steps",
      );
      await turnOn();
      expect(wrapper!.find('[data-test="rum-analytics-funnel-compare-legend"]').exists()).toBe(
        false,
      );
      expect(wrapper!.text()).not.toContain("Bars: share of step-1");
      expect(wrapper!.text()).not.toContain("Change: conversion from the step above.");
      expect(colTip("of-first")).toBe(
        "Share of step 1 that reached this step. Solid bar: this period. Hatched bar: previous period.",
      );
      expect(colTip("change")).toBe(
        "Change in percentage points, in conversion from the step above.",
      );
    });

    it("with a breakdown and 1 week ago, the breakdown table names that period", async () => {
      answerPrevious(() => [{ dim: "Chrome", c1: 100, c2: 50 }]);
      await mountFunnels({ fc: "1w", period: "1d" });
      await setSteps([
        ["p", "/a"],
        ["c", "b"],
      ]);
      useProductAnalytics().funnel.value = {
        ...useProductAnalytics().funnel.value,
        breakdown: "browser",
      };
      await settle();
      const table = wrapper!.find('[data-test="rum-analytics-funnel-breakdown"]');
      expect(table.text()).toContain("1 week ago");
      expect(table.text()).not.toContain("Previous period");
      expect(text("rum-analytics-funnel-breakdown-row-0-prev")).toBe("50.0%");
    });

    it("with a breakdown, compares each value's overall conversion in its own columns", async () => {
      answerPrevious(() => [
        { dim: "Chrome", c1: 100, c2: 50 },
        { dim: "Safari", c1: 10, c2: 5 },
      ]);
      await mountFunnels({ fc: "prev" });
      await setSteps([
        ["p", "/a"],
        ["c", "b"],
      ]);
      useProductAnalytics().funnel.value = {
        ...useProductAnalytics().funnel.value,
        breakdown: "browser",
      };
      await settle();
      expect(prevCalls().at(-1)!.sql).toMatch(/SELECT dim, /);
      const table = wrapper!.find('[data-test="rum-analytics-funnel-breakdown"]');
      expect(table.text()).toContain("Previous period");
      expect(table.text()).toContain("Change (pts)");
      expect(text("rum-analytics-funnel-breakdown-row-0-prev")).toBe("50.0%");
      expect(text("rum-analytics-funnel-breakdown-row-1-prev")).toBe("—");
      expect(table.text()).toContain("Safari");
      const safari = table
        .findAll("[data-test^=rum-analytics-funnel-breakdown-row-]")
        .find((c) => c.text() === "Safari")!
        .element.closest("tr")!.textContent!;
      // Steps, this period's conversion and its median are dashes; only the previous period has a value.
      expect(safari).toBe("Safari————50.0%—");
    });
  });

  describe("conversion over time, Steps | Trend (P0-9)", () => {
    type Call = { sql: string; start_time: number; end_time: number };
    const calls = (): Call[] =>
      vi.mocked(searchService.search).mock.calls.map((c) => c[0].query.query as Call);
    const trendCalls = () => calls().filter((q) => / AS bk, | AS gd, /.test(q.sql));
    const fourSteps = [
      ["p", "/a"],
      ["c", "b"],
      ["p", "/c"],
      ["c", "d"],
    ];

    const fourPages = [
      ["p", "/a"],
      ["p", "/b"],
      ["p", "/c"],
      ["p", "/d"],
    ];
    const FROM = "rum-analytics-funnel-trend-from-select";
    const TO = "rum-analytics-funnel-trend-to-select";
    const sel = (dt: string) => wrapper!.findComponent(`[data-test="${dt}"]`);
    const follows = (a: Element, b: Element) =>
      !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

    beforeEach(() => {
      routes.unshift([/ AS bk, | AS gd, /, () => [{ bk: 1, ca: 20, cb: 5 }]]);
    });

    it("Steps view and page load never run the trend query", async () => {
      await mountFunnels();
      await setSteps(fourSteps);
      expect(trendCalls()).toHaveLength(0);
      expect(wrapper!.find('[data-test="rum-analytics-funnel-trend"]').exists()).toBe(false);
      expect(wrapper!.find('[data-test="rum-analytics-funnel-trend-steps"]').exists()).toBe(false);
    });

    it("Trend runs once, writes fv=trend, holds Alert me back, and Steps comes back without a rerun", async () => {
      await mountFunnels();
      await setSteps(fourSteps);
      const stepsRuns = funnelSqls().length;
      await wrapper!.find('[data-test="rum-analytics-funnel-view-trend"]').trigger("click");
      await settle();
      expect(router.currentRoute.value.query.fv).toBe("trend");
      expect(trendCalls()).toHaveLength(1);
      expect(trendCalls()[0].sql).toContain("MIN(CASE WHEN m1 = 1 THEN ts END) AS entry_ts");
      expect(funnelSqls()).toHaveLength(stepsRuns);
      expect(wrapper!.find('[data-test="rum-analytics-funnel-trend-table"]').text()).toContain(
        "Entered step 1",
      );
      expect(
        wrapper!.find('[data-test="rum-analytics-funnel-alert-btn"]').attributes("disabled"),
      ).toBeDefined();
      expect(wrapper!.find('[data-test="rum-analytics-funnel-steps-table"]').exists()).toBe(false);
      await wrapper!.find('[data-test="rum-analytics-funnel-view-steps"]').trigger("click");
      await settle();
      expect(vi.mocked(analytics.track).mock.calls).toEqual(
        expect.arrayContaining([
          ["rum_funnel_view_changed", { view: "trend" }],
          ["rum_funnel_view_changed", { view: "steps" }],
        ]),
      );
      expect(router.currentRoute.value.query.fv).toBeUndefined();
      expect(trendCalls()).toHaveLength(1);
      expect(funnelSqls()).toHaveLength(stepsRuns);
      expect(wrapper!.find('[data-test="rum-analytics-funnel-steps-table"]').exists()).toBe(true);
    });

    it("View as reads Steps while too few steps hide the trend, and keeps the Trend choice", async () => {
      await mountFunnels({ fv: "trend" });
      await setSteps([["p", "/a"]]);
      const state = (dt: string) => wrapper!.find(`[data-test="${dt}"]`).attributes("data-state");
      expect(state("rum-analytics-funnel-view-steps")).toBe("on");
      expect(state("rum-analytics-funnel-view-trend")).toBe("off");
      expect(useProductAnalytics().funnelView.value).toBe("trend");
      await setSteps(fourSteps);
      expect(state("rum-analytics-funnel-view-trend")).toBe("on");
    });

    it("the Interval select shows Auto for a pick the range rules out, keeping the pick", async () => {
      // Sixty days is always past the daily bucket cap, whatever today's date.
      await mountFunnels({ fv: "trend", period: "60d" });
      await setSteps(fourSteps);
      useProductAnalytics().funnelInterval.value = "day";
      await settle();
      expect(sel("rum-analytics-funnel-trend-interval-select").props("modelValue")).toBe("auto");
      expect(useProductAnalytics().funnelInterval.value).toBe("day");
    });

    it("an attribute breakdown's lines rank at its pinned step, or wait for the funnel's start step", async () => {
      const PAY = "context_payment_method";
      const { performanceState } = usePerformance();
      performanceState.data.streams._rumdata = {
        name: "_rumdata",
        schema: { usr_email: { name: "usr_email" }, [PAY]: { name: PAY } },
      };
      routes.unshift([
        /SELECT dim, /,
        () => [
          { dim: "card", c1: 20, c2: 18, c3: 17, c4: 17, dc1: 0, dc2: 0, dc3: 17, dc4: 17 },
          { dim: null, c1: 60, c2: 30, c3: 3, c4: 1, dc1: 0, dc2: 0, dc3: 0, dc4: 0 },
        ],
      ]);
      await mountFunnels({ fv: "trend" });
      await setSteps(fourSteps);
      const pa = useProductAnalytics();
      pa.funnel.value = { ...pa.funnel.value, breakdown: { f: PAY, s: 2 } };
      await settle();
      expect(trendCalls().at(-1)!.sql).toContain("SUM(r1) AS c1, SUM(r2) AS c2, SUM(r1) AS ca");
      pa.funnel.value = { ...pa.funnel.value, breakdown: { f: PAY } };
      await settle();
      await settle();
      expect(trendCalls().at(-1)!.sql).toContain("SUM(r3) AS c3, SUM(r1) AS ca");
      expect(trendCalls().at(-1)!.sql).toContain("un = 0 AND tot > 0 AND rk <= 5");
    });

    it("a pair from the link picks its own reach columns; a pair the funnel cannot hold falls back", async () => {
      await mountFunnels({ fv: "trend", fp: "2-3" });
      await setSteps(fourSteps);
      expect(trendCalls().at(-1)!.sql).toMatch(
        /SUM\(r2\) AS ca, SUM\(r3\) AS cb FROM ps WHERE r2 = 1/,
      );
      expect(sel(FROM).props("modelValue")).toBe(2);
      expect(sel(TO).props("modelValue")).toBe(3);
      useProductAnalytics().funnelPair.value = { a: 3, b: 9 };
      await settle();
      expect(trendCalls().at(-1)!.sql).toMatch(/SUM\(r1\) AS ca, SUM\(r4\) AS cb/);
      expect(sel(FROM).props("modelValue")).toBe(1);
      expect(sel(TO).props("modelValue")).toBe(4);
    });

    it("removing a step resets a pair it breaks to step 1 → the last step", async () => {
      await mountFunnels({ fv: "trend", fp: "3-4" });
      await setSteps(fourSteps);
      expect(sel(FROM).props("modelValue")).toBe(3);
      await setSteps(fourSteps.slice(0, 3));
      expect(sel(FROM).props("modelValue")).toBe(1);
      expect(sel(TO).props("modelValue")).toBe(3);
      expect(trendCalls().at(-1)!.sql).toMatch(/SUM\(r1\) AS ca, SUM\(r3\) AS cb/);
    });

    it("Trend puts Conversion from, to and Interval in a row under the toolbar, with no pair select left in the toolbar", async () => {
      await mountFunnels({ fv: "trend" });
      await setSteps(fourSteps);
      const row = wrapper!.find('[data-test="rum-analytics-funnel-trend-steps"]');
      expect(row.exists()).toBe(true);
      expect(row.text()).toContain("Conversion from");
      expect(row.text()).toContain("Interval");
      const fromId = sel(FROM).props("id") as string;
      expect(fromId).toBeTruthy();
      expect(row.find(`label[for="${fromId}"]`).text()).toBe("Conversion from");
      const toId = sel(TO).props("id") as string;
      expect(toId).toBeTruthy();
      expect(row.find(`label[for="${toId}"]`).text()).toBe("to");
      for (const dt of [FROM, TO, "rum-analytics-funnel-trend-interval-select"])
        expect(row.find(`[data-test="${dt}"]`).exists()).toBe(true);
      const controls = wrapper!.find('[data-test="rum-analytics-funnel-toolbar-controls"]');
      expect(controls.find(`[data-test="${FROM}"]`).exists()).toBe(false);
      expect(
        controls.find('[data-test="rum-analytics-funnel-trend-interval-select"]').exists(),
      ).toBe(false);
      expect(wrapper!.find('[data-test="rum-analytics-funnel-trend-pair"]').exists()).toBe(false);
      expect(wrapper!.find('[data-test="rum-analytics-funnel-trend-pair-select"]').exists()).toBe(
        false,
      );
      expect(controls.text()).not.toContain("Conversion from");
      const chart = wrapper!.find('[data-test="rum-analytics-funnel-trend"]');
      expect(follows(controls.element, row.element)).toBe(true);
      expect(follows(row.element, chart.element)).toBe(true);
    });

    it("Conversion from, to and Interval are plain menus their labels focus; from and to fit a step name", async () => {
      await mountFunnels({ fv: "trend" });
      await setSteps(fourSteps);
      expectLabelFocusesSelect(FROM, "Conversion from");
      expectLabelFocusesSelect(TO, "to");
      expectLabelFocusesSelect("rum-analytics-funnel-trend-interval-select", "Interval");
      expect(sel(FROM).props("width")).toBe("md");
      expect(sel(TO).props("width")).toBe("md");
    });

    it("from lists steps 1 to n-1 and to the later steps, as N · step name, with the last step marked", async () => {
      await mountFunnels({ fv: "trend" });
      await setSteps(fourPages);
      const labels = (dt: string) =>
        (sel(dt).props("options") as { label: unknown }[]).map((o) => String(o.label));
      const values = (dt: string) =>
        (sel(dt).props("options") as { value: unknown }[]).map((o) => o.value);
      expect(labels(FROM)).toEqual(["1 · /a", "2 · /b", "3 · /c"]);
      expect(values(FROM)).toEqual([1, 2, 3]);
      expect(values(TO)).toEqual([2, 3, 4]);
      const to = labels(TO);
      expect(to[0]).toBe("2 · /b");
      expect(to[1]).toBe("3 · /c");
      expect(to[2]).toContain("4 · /d");
      expect(to[2]).toContain("last step");
      expect(sel(FROM).props("modelValue")).toBe(1);
      expect(sel(TO).props("modelValue")).toBe(4);
    });

    it("picking from and to writes fp, from at or past to moves to to the last step, and step 1 → last drops fp", async () => {
      await mountFunnels({ fv: "trend" });
      await setSteps(fourSteps);
      const pick = async (dt: string, v: number) => {
        sel(dt).vm.$emit("update:modelValue", v);
        await settle();
      };
      await pick(FROM, 2);
      expect(router.currentRoute.value.query.fp).toBe("2-4");
      expect((sel(TO).props("options") as { value: unknown }[]).map((o) => o.value)).toEqual([
        3, 4,
      ]);
      expect(trendCalls().at(-1)!.sql).toMatch(/SUM\(r2\) AS ca, SUM\(r4\) AS cb/);
      await pick(TO, 3);
      expect(router.currentRoute.value.query.fp).toBe("2-3");
      await pick(FROM, 3);
      expect(router.currentRoute.value.query.fp).toBe("3-4");
      expect(sel(TO).props("modelValue")).toBe(4);
      await pick(FROM, 1);
      expect(router.currentRoute.value.query.fp).toBeUndefined();
      expect(sel(TO).props("modelValue")).toBe(4);
    });

    it("a 2-step funnel shows both step selects disabled", async () => {
      await mountFunnels({ fv: "trend" });
      await setSteps(fourSteps.slice(0, 2));
      expect(sel(FROM).props("disabled")).toBe(true);
      expect(sel(TO).props("disabled")).toBe(true);
      await setSteps(fourSteps.slice(0, 3));
      expect(sel(FROM).props("disabled")).toBeFalsy();
      expect(sel(TO).props("disabled")).toBeFalsy();
    });

    it("a step's Show conversion trend from this step opens Trend from that step to the last", async () => {
      await mountFunnels();
      await setSteps(fourSteps);
      expect(wrapper!.find('[data-test="rum-analytics-funnel-step-3-trend-from"]').exists()).toBe(
        false,
      );
      await wrapper!.find('[data-test="rum-analytics-funnel-step-1-trend-from"]').trigger("click");
      await settle();
      expect(router.currentRoute.value.query.fv).toBe("trend");
      expect(router.currentRoute.value.query.fp).toBe("2-4");
      expect(sel(FROM).props("modelValue")).toBe(2);
      expect(sel(TO).props("modelValue")).toBe(4);
      expect(trendCalls().at(-1)!.sql).toMatch(/SUM\(r2\) AS ca, SUM\(r4\) AS cb/);
    });

    it("Show conversion trend from this step moves focus to the Conversion from select", async () => {
      await mountFunnels();
      await setSteps(fourSteps);
      await wrapper!.find('[data-test="rum-analytics-funnel-step-1-trend-from"]').trigger("click");
      await settle();
      expect(document.activeElement).not.toBe(document.body);
      expect(sel(FROM).element.contains(document.activeElement)).toBe(true);
    });

    it("trend-from-step on step 1 opens Trend at the default pair, clearing a picked one", async () => {
      await mountFunnels({ fp: "2-3" });
      await setSteps(fourSteps);
      wrapper!.findComponent({ name: "FunnelLayoutRail" }).vm.$emit("trend-from-step", 1);
      await settle();
      expect(router.currentRoute.value.query.fv).toBe("trend");
      expect(router.currentRoute.value.query.fp).toBeUndefined();
      expect(sel(FROM).props("modelValue")).toBe(1);
      expect(sel(TO).props("modelValue")).toBe(4);
    });

    it("with compare on, runs the trend again over the window before", async () => {
      await mountFunnels({ fv: "trend", fc: "prev" });
      await setSteps(fourSteps);
      const cur = useProductAnalytics().range.value!;
      const prev = trendCalls().filter((q) => q.end_time === cur.startUs);
      expect(prev).toHaveLength(1);
      expect(prev[0].start_time).toBe(cur.startUs - (cur.endUs - cur.startUs));
      expect(
        wrapper!.find('[data-test="rum-analytics-funnel-trend-table"] thead').text(),
      ).toContain("Previous period, same day");
    });

    it("switching compare from the previous period to 1 week ago runs the trend's previous line again", async () => {
      await mountFunnels({ fv: "trend", fc: "prev", period: "3d" });
      await setSteps(fourSteps);
      const cur = useProductAnalytics().range.value!;
      const prevTrend = () => trendCalls().filter((q) => q.end_time <= cur.startUs);
      expect(prevTrend()).toHaveLength(1);
      expect(prevTrend()[0].end_time).toBe(cur.startUs);
      sel("rum-analytics-funnel-compare-select").vm.$emit("update:modelValue", "1w");
      await settle();
      expect(router.currentRoute.value.query.fc).toBe("1w");
      expect(prevTrend()).toHaveLength(2);
      expect(prevTrend()[1].start_time).toBe(cur.startUs - 7 * 86_400_000_000);
      expect(prevTrend()[1].end_time).toBe(cur.endUs - 7 * 86_400_000_000);
    });

    it("an offset the 7-day range cannot use runs the trend's previous line over the previous period and keeps fc", async () => {
      await mountFunnels({ fv: "trend", fc: "1d" });
      await setSteps(fourSteps);
      const cur = useProductAnalytics().range.value!;
      const prevTrend = trendCalls().filter((q) => q.end_time <= cur.startUs);
      expect(prevTrend).toHaveLength(1);
      expect(prevTrend[0].end_time).toBe(cur.startUs);
      expect(prevTrend[0].start_time).toBe(cur.startUs - (cur.endUs - cur.startUs));
      expect(router.currentRoute.value.query.fc).toBe("1d");
    });

    describe("the missing comparison line with a breakdown", () => {
      const WARN = "rum-analytics-funnel-trend-compare-warning";
      const warn = () => wrapper!.find(`[data-test="${WARN}"]`);
      const withBreakdown = async () => {
        const pa = useProductAnalytics();
        pa.funnel.value = { ...pa.funnel.value, breakdown: "browser" };
        await settle();
      };

      it("shows a warning icon at the end of the Conversion from row only in Trend with compare and a breakdown", async () => {
        await mountFunnels({ fv: "trend", fc: "prev" });
        await setSteps(fourSteps);
        expect(warn().exists()).toBe(false);
        await withBreakdown();
        const row = wrapper!.find('[data-test="rum-analytics-funnel-trend-steps"]');
        const btn = row.find(`[data-test="${WARN}"]`);
        expect(btn.exists()).toBe(true);
        expect(btn.attributes("aria-label")).toBe("About the missing comparison line");
        expect(btn.text()).toBe("");
        expect(btn.element.closest(".ms-auto")).not.toBeNull();
        sel("rum-analytics-funnel-compare-select").vm.$emit("update:modelValue", "off");
        await settle();
        expect(warn().exists()).toBe(false);
      });

      it("is not shown when the range is too long to compare", async () => {
        await mountFunnels({ fv: "trend", fc: "prev", period: "60d" });
        await setSteps(fourSteps);
        await withBreakdown();
        expect(wrapper!.find('[data-test="rum-analytics-funnel-trend-steps"]').exists()).toBe(true);
        expect(warn().exists()).toBe(false);
      });

      it("names the offset's dates in the popover with 1 week ago on a 1-day range", async () => {
        await mountFunnels({ fv: "trend", fc: "1w", period: "1d" });
        await setSteps(fourSteps);
        await withBreakdown();
        const range = useProductAnalytics().range.value!;
        const week = 7 * 86_400_000_000;
        const dates = formatWindow(
          { startUs: range.startUs - week, endUs: range.endUs - week },
          "UTC",
        );
        await warn().trigger("click");
        await settle();
        expect(wrapper!.text()).toContain(`the whole funnel with ${dates}.`);
      });

      it("is not shown in Steps view with compare and a breakdown", async () => {
        await mountFunnels({ fc: "prev" });
        await setSteps(fourSteps);
        await withBreakdown();
        expect(warn().exists()).toBe(false);
      });

      it("moves focus to the Conversion from select after Remove breakdown unmounts the popover", async () => {
        await mountFunnels({ fv: "trend", fc: "prev" });
        await setSteps(fourSteps);
        await withBreakdown();
        await warn().trigger("click");
        await settle();
        const remove = wrapper!.find(
          '[data-test="rum-analytics-funnel-trend-compare-remove-breakdown"]',
        );
        (remove.element as HTMLElement).focus();
        await remove.trigger("click");
        await settle();
        expect(warn().exists()).toBe(false);
        expect(document.activeElement).not.toBe(document.body);
        expect(sel(FROM).element.contains(document.activeElement)).toBe(true);
      });

      it("opens a popover saying why, and its Remove breakdown clears the breakdown and closes it", async () => {
        await mountFunnels({ fv: "trend", fc: "prev" });
        await setSteps(fourSteps);
        await withBreakdown();
        const range = useProductAnalytics().range.value!;
        const prevRange = formatWindow(
          { startUs: range.startUs - (range.endUs - range.startUs), endUs: range.startUs },
          "UTC",
        );
        expect(wrapper!.text()).not.toContain("The chart has no comparison line");
        await warn().trigger("click");
        await settle();
        const body = wrapper!.text();
        expect(body).toMatch(
          /The chart has no comparison line while a breakdown is on: .+ is its own line\. The headline still compares the whole funnel with /,
        );
        expect(body).toMatch(/breakdown is on: [^.]*\bBrowser\b[^.]* is its own line\./);
        expect(body).not.toContain("each Browser is its own line");
        expect(body).toContain(`the whole funnel with ${prevRange}.`);
        const remove = wrapper!
          .findAllComponents(OButton)
          .find((b) => b.text() === "Remove breakdown" && !b.element.closest("aside"));
        expect(remove).toBeTruthy();
        expect(remove!.props("variant")).toBe("outline");
        await remove!.trigger("click");
        await settle();
        expect(useProductAnalytics().funnel.value.breakdown).toBeFalsy();
        expect(warn().exists()).toBe(false);
        expect(wrapper!.text()).not.toContain("The chart has no comparison line");
      });

      it("stays hidden for a breakdown on a field this app's data lacks, since the chart compares", async () => {
        await mountFunnels({ fv: "trend", fc: "prev" });
        await setSteps(fourSteps);
        const pa = useProductAnalytics();
        pa.funnel.value = { ...pa.funnel.value, breakdown: { f: "context_missing" } };
        await settle();
        expect(warn().exists()).toBe(false);
      });
    });

    it("Add to dashboard from Trend adds a line panel bucketed by histogram", async () => {
      await mountFunnels({ fv: "trend" });
      await setSteps(fourSteps);
      await wrapper!.find('[data-test="rum-analytics-funnel-add-dashboard-btn"]').trigger("click");
      await flushPromises();
      const panels = wrapper!.findComponent({ name: "AddToDashboard" }).props("panels") as {
        type: string;
        queries: { query: string }[];
      }[];
      expect(panels[0].type).toBe("line");
      expect(panels[0].queries[0].query).toContain("histogram(entry_ts, '1 day')");
    });

    it("Add to dashboard from Trend bakes the picked steps and interval into the panel", async () => {
      await mountFunnels({ fv: "trend", period: "30d" });
      await setSteps(fourSteps);
      sel(FROM).vm.$emit("update:modelValue", 2);
      await settle();
      sel(TO).vm.$emit("update:modelValue", 3);
      await settle();
      sel("rum-analytics-funnel-trend-interval-select").vm.$emit("update:modelValue", "week");
      await settle();
      expect(useProductAnalytics().funnelPair.value).toEqual({ a: 2, b: 3 });
      await wrapper!.find('[data-test="rum-analytics-funnel-add-dashboard-btn"]').trigger("click");
      await flushPromises();
      const panels = wrapper!.findComponent({ name: "AddToDashboard" }).props("panels") as {
        title: string;
        queries: { query: string }[];
      }[];
      expect(String(panels[0].title)).toBe("Conversion over time: b → /c");
      expect(panels[0].queries[0].query).toContain("histogram(entry_ts, '1 week')");
    });
  });
});
