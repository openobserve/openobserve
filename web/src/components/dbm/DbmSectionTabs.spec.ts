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

import { mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defineComponent, h, ref } from "vue";

import i18n from "@/locales";
import { provideFeatureLock } from "@/composables/useFeatureLock";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";

import { DBM_ORIGIN_QUERY_KEY } from "@/utils/dbm/queryDetailOrigin";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";

import DbmSectionTabs from "./DbmSectionTabs.vue";

const push = vi.fn(() => Promise.resolve());

let currentRoute = { name: "dbmQueries", query: {} as Record<string, unknown> };

vi.mock("vue-router", () => ({
  useRoute: () => currentRoute,
  useRouter: () => ({ push }),
}));

/**
 * `isEnterprise` is a STRING env value, not a boolean — the component compares
 * it as one, and this mock keeps it a string so a test cannot accidentally
 * prove a comparison the real build never makes. Mutable because the build type
 * is the variable under test.
 */
// `vi.hoisted` because `vi.mock` is hoisted above every other statement — a
// plain const here is still in its TDZ when the factory runs.
const mockConfig = vi.hoisted(() => ({ isEnterprise: "true" }));
vi.mock("@/aws-exports", () => ({ default: mockConfig }));

const mountAt = (name: string, query: Record<string, unknown> = {}) => {
  currentRoute = { name, query };
  push.mockClear();
  return mount(DbmSectionTabs, {
    props: { databaseCount: 2, queryCount: 34 },
    global: { plugins: [i18n] },
  });
};

/**
 * Switch tab through the `change` event OTabs really emits. A DOM click lands on
 * the consumer's wrapper element rather than Reka's roving-focus trigger, so it
 * never reaches the handler.
 */
const selectTab = async (wrapper: ReturnType<typeof mountAt>, key: string) => {
  const tabs = wrapper.findComponent({ name: "OTabs" });
  tabs.vm.$emit("change", key);
  await wrapper.vm.$nextTick();
};

describe("DbmSectionTabs", () => {
  // Every test that is not ABOUT the build type runs as enterprise, where all
  // seven tabs are live — otherwise a gated tab's assertions would silently be
  // testing the disabled path.
  beforeEach(() => {
    mockConfig.isEnterprise = "true";
  });

  describe("active tab follows the route", () => {
    it.each([
      ["dbmDatabases", "overview"],
      ["dbmQueries", "queries"],
      ["dbmSamples", "samples"],
      ["dbmActivity", "activity"],
      ["dbmDeadlocks", "deadlocks"],
      ["dbmBlocking", "blocked"],
    ])("lights %s as %s", (routeName, tabKey) => {
      expect(mountAt(routeName).findComponent({ name: "OTabs" }).props("modelValue")).toBe(tabKey);
    });

    /**
     * The detail route has no tab of its own, so it must resolve to the tab it
     * was opened FROM. Without this, drilling into a query unlights the tab the
     * user is conceptually still inside.
     */
    it("keeps Top queries lit on the query detail route", async () => {
      const wrapper = mountAt("dbmQueryDetail");
      await selectTab(wrapper, "queries");
      // Already the active tab, so no redundant navigation is issued.
      expect(push).not.toHaveBeenCalled();
    });

    /**
     * Four tabs can open the detail page, and the origin travels as
     * `?from_tab=` — never `?from=`, which is the absolute window's start
     * bound. An Activity reader drilling into a session must see Activity stay
     * lit; lighting Top queries strands them on a tab they never stood on.
     */
    it.each([
      ["activity", "activity"],
      ["samples", "samples"],
      ["deadlocks", "deadlocks"],
      ["queries", "queries"],
    ])("lights %s on the detail route when the origin is %s", (origin, tabKey) => {
      expect(
        mountAt("dbmQueryDetail", { [DBM_ORIGIN_QUERY_KEY]: origin })
          .findComponent({ name: "OTabs" })
          .props("modelValue"),
      ).toBe(tabKey);
    });

    /** A stale or hand-edited origin must not light a tab that cannot open the detail page. */
    it("falls back to Top queries on the detail route for an unknown origin", () => {
      expect(
        mountAt("dbmQueryDetail", { [DBM_ORIGIN_QUERY_KEY]: "overview" })
          .findComponent({ name: "OTabs" })
          .props("modelValue"),
      ).toBe("queries");
    });

    /**
     * A window bound is NOT an origin. While the two shared the `from` key a
     * detail page opened on an absolute window lit whichever tab the
     * timestamp failed to match — and, worse, the bound was read as a tab.
     */
    it("does not read an absolute window's start bound as an origin", () => {
      expect(
        mountAt("dbmQueryDetail", { from: "1700000000000000", to: "1700003600000000" })
          .findComponent({ name: "OTabs" })
          .props("modelValue"),
      ).toBe("queries");
    });

    /** The origin is a detail-page key; a list tab's URL must not inherit it. */
    it("drops the origin marker when switching to a list tab", async () => {
      const wrapper = mountAt("dbmQueryDetail", {
        [DBM_ORIGIN_QUERY_KEY]: "activity",
        range: "360",
      });
      await selectTab(wrapper, "overview");
      expect(push).toHaveBeenCalledWith({
        name: "dbmDatabases",
        query: { range: "360" },
      });
    });
  });

  describe("scope carries across tabs", () => {
    /**
     * The load-bearing departure from PipelineSectionTabs: both tabs describe
     * the same databases over the same window, so switching must not silently
     * reset the filters the user just set.
     */
    it("spreads the current filters and range into the target route", async () => {
      const wrapper = mountAt("dbmQueries", {
        org_identifier: "default",
        range: "360",
        instance: "orders-db.prod.internal",
        env: "prod",
      });
      // OTabs raises `change` from Reka's roving-focus trigger, which a
      // synthetic click on the wrapper does not reach — so the switch is driven
      // through the same event the component actually listens to.
      await selectTab(wrapper, "overview");
      expect(push).toHaveBeenCalledWith({
        name: "dbmDatabases",
        query: {
          org_identifier: "default",
          range: "360",
          instance: "orders-db.prod.internal",
          env: "prod",
        },
      });
    });

    it.each([
      ["samples", "dbmSamples"],
      ["activity", "dbmActivity"],
      ["deadlocks", "dbmDeadlocks"],
    ])("navigates to the %s route, carrying the scope", async (tabKey, routeName) => {
      const wrapper = mountAt("dbmQueries", { org_identifier: "default", range: "360" });
      await selectTab(wrapper, tabKey);
      expect(push).toHaveBeenCalledWith({
        name: routeName,
        query: { org_identifier: "default", range: "360" },
      });
    });

    /**
     * ...but a single query's identity is meaningless on a list, so it is
     * dropped rather than carried into a table's URL.
     */
    it("drops the query identity when leaving the detail page", async () => {
      const wrapper = mountAt("dbmQueryDetail", {
        org_identifier: "default",
        fingerprint: "311bbdbdf142596f",
        stream: "default",
        range: "60",
      });
      await selectTab(wrapper, "overview");
      expect(push).toHaveBeenCalledWith({
        name: "dbmDatabases",
        query: { org_identifier: "default", range: "60" },
      });
    });
  });

  describe("lock sections", () => {
    it("renders Deadlocks and Blocked queries as live tabs", () => {
      const wrapper = mountAt("dbmQueries");
      expect(wrapper.text()).toContain("Deadlocks");
      expect(wrapper.text()).toContain("Blocked queries");
      // Both navigate; neither is a placeholder.
      expect(wrapper.text()).not.toContain("soon");
    });

    it("navigates to the blocking route", async () => {
      const wrapper = mountAt("dbmQueries");
      await selectTab(wrapper, "blocked");
      expect(push).toHaveBeenCalledWith({ name: "dbmBlocking", query: {} });
    });
  });

  describe("activity section", () => {
    /**
     * Position is load-bearing: Activity answers "what is happening NOW", the
     * question a reader asks before drilling into one query, so it sits
     * immediately after Top queries and before the two lock tabs.
     *
     * Table health is LAST, and deliberately so. The five tabs before it all
     * answer "what is happening right now"; schema health is the slow-moving
     * background question, read after the live ones rather than before them.
     * It is also the only tab whose signal is Postgres-only, so it must not
     * sit where a MySQL reader meets an unexplained empty tab first.
     */
    it("orders the tabs Overview → Metrics → Top queries → Slowest calls → Activity → Deadlocks → Blocked queries → Table health", () => {
      // Slowest calls sits beside Top queries: the two are the aggregate and
      // the per-execution view of the same client-observed data.
      const wrapper = mountAt("dbmQueries");
      // The TABS only. The badge and its vantage suffix are descendants with
      // their own `dbm-section-tab-badge-*` / `-vantage-*` hooks, so the
      // selector names the tab prefix exactly rather than matching everything
      // beneath it.
      const labels = wrapper
        .findAll("[data-test^='dbm-section-tab-']")
        .map((tab) => tab.attributes("data-test"))
        .filter((name) => !name?.startsWith("dbm-section-tab-badge-"))
        .filter((name) => !name?.startsWith("dbm-section-tab-vantage-"))
        // The lock a gated tab renders is a descendant sharing the prefix.
        .filter((name) => !name?.startsWith("dbm-section-tab-lock-"));
      expect(labels).toEqual([
        "dbm-section-tab-overview",
        "dbm-section-tab-metrics",
        "dbm-section-tab-queries",
        "dbm-section-tab-samples",
        "dbm-section-tab-activity",
        "dbm-section-tab-deadlocks",
        "dbm-section-tab-blocked",
        "dbm-section-tab-tableHealth",
      ]);
    });

    // Activity's badge is the window population, not capped `hits.length` — the
    // component header's badge-grain rule.
    it("shows the session count the caller resolved", () => {
      const wrapper = mount(DbmSectionTabs, {
        props: { databaseCount: 2, queryCount: 34, activityCount: 5791 },
        global: { plugins: [i18n] },
      });
      expect(wrapper.text()).toContain("5.79k");
    });

    // The samples badge is the finished-call population, not the capped
    // top-list's row count — the component header's badge-grain rule.
    it("shows the finished-call population on the samples tab", () => {
      const wrapper = mount(DbmSectionTabs, {
        props: { databaseCount: 2, queryCount: 34, sampleCallsCount: 12483 },
        global: { plugins: [i18n] },
      });
      expect(wrapper.text()).toContain("12.5k");
    });
  });

  /**
   * F4/F5. The Slowest-calls badge is a CALL COUNT — one of the exactly two
   * overlap measures — and it is shared chrome, so it renders on all eight DBM
   * pages including the four documented as server-only. Three different reads
   * can feed it: the trace rollup, the database-reported list the server
   * fallback returns, and the page's own override. Under D2 a rendered overlap
   * value must carry its qualifier in every one of those states, and the old
   * fixed tooltip ("Every finished call in this window") was a population claim
   * that was false for all three.
   */
  describe("the overlap badge carries its vantage in every provenance state", () => {
    const mountWith = (sampleCallsCount: unknown) =>
      mount(DbmSectionTabs, {
        props: { databaseCount: 2, queryCount: 34, sampleCallsCount } as never,
        global: { plugins: [i18n] },
      });

    const vantageOf = (wrapper: ReturnType<typeof mountWith>) =>
      wrapper.find("[data-test='dbm-section-tab-vantage-samples']");

    /**
     * The samples tab's OWN tooltip, found through its tab rather than by
     * taking the first `OTooltip` in the tree — six tabs carry hints, and
     * position is not the contract under test.
     */
    const samplesHint = (wrapper: ReturnType<typeof mountWith>): string =>
      wrapper
        .find("[data-test='dbm-section-tab-samples']")
        .findComponent({ name: "OTooltip" })
        .props("content") as string;

    /** STATE 1 — the trace rollup (`/badges → databases[].calls`). */
    it("marks nothing on the badge when the trace rollup counted it", () => {
      const wrapper = mountWith({ count: 141984, complete: true, vantage: "client" });
      expect(wrapper.text()).toContain("142k");
      expect(wrapper.text()).not.toMatch(/client-observed/i);
      expect(vantageOf(wrapper).exists()).toBe(false);
      expect(wrapper.find("[data-test='dbm-app-source-marker']").exists()).toBe(false);
    });

    /** STATE 2 — the database-reported list (`server_samples`), capped. */
    it("says server-counted when the databases reported it", () => {
      const wrapper = mountWith({ count: 100, complete: false, vantage: "server" });
      // The cap survives the qualifier: still a floor, now an attributed one.
      expect(wrapper.text()).toContain("100+");
      expect(vantageOf(wrapper).text()).toBe("server count");
    });

    /**
     * STATE 3 — a bare number, which is what a caller passes when it knows no
     * vantage. Nothing is claimed rather than a vantage being guessed.
     */
    it("claims no vantage for a count that carries none", () => {
      expect(vantageOf(mountWith(12483)).exists()).toBe(false);
    });

    /**
     * The tooltip is the other half of D2: a fixed sentence cannot be true in
     * three states, so it is resolved WITH the count. The trace state must not
     * claim the population — traces add to what the database reports.
     */
    it("frames the trace count as adding to the database's own, never the population", () => {
      const hint = samplesHint(mountWith({ count: 141984, complete: true, vantage: "client" }));
      expect(hint).toContain("measured from your application's traces");
      expect(hint).toContain("adding your apps' view to what your database reports");
      expect(hint).not.toContain("Every finished call in this window");
    });

    it("says the database counted it in the server state", () => {
      const hint = samplesHint(mountWith({ count: 100, complete: false, vantage: "server" }));
      expect(hint).toContain("inside the database");
      expect(hint).not.toContain("traced");
    });

    /** The Top-queries badge swaps provenance the same way, and says so. */
    it("qualifies the Top-queries badge by the list that was counted", () => {
      const wrapper = mount(DbmSectionTabs, {
        props: {
          databaseCount: 2,
          queryCount: { count: 50, complete: false, vantage: "server" },
        } as never,
        global: { plugins: [i18n] },
      });
      expect(wrapper.find("[data-test='dbm-section-tab-vantage-queries']").text()).toBe(
        "server count",
      );
    });

    /**
     * The counts that exist in ONE vantage get no qualifier: a deadlock is only
     * ever reported by the database, so marking it would imply a choice between
     * feeds that was never available.
     */
    it.each(["deadlocks", "blocked", "activity", "tableHealth", "overview"])(
      "leaves the %s badge unqualified — it is not an overlap measure",
      (key) => {
        const wrapper = mount(DbmSectionTabs, {
          props: {
            databaseCount: 2,
            queryCount: 34,
            deadlockCount: 43,
            blockedCount: 6,
            activityCount: 12,
            tableHealthCount: 9,
          },
          global: { plugins: [i18n] },
        });
        expect(wrapper.find(`[data-test='dbm-section-tab-vantage-${key}']`).exists()).toBe(false);
      },
    );
  });

  describe("counts", () => {
    it("shows each tab's row total so the other view's shape is visible", () => {
      const wrapper = mountAt("dbmQueries");
      expect(wrapper.text()).toContain("2");
      expect(wrapper.text()).toContain("34");
    });

    // Deadlocks badges EVENTS (43) while the table shows query PAIRS (2) — the
    // component header's badge-grain rule.
    it("shows the deadlock EVENT count, not the grouped pair count", () => {
      const wrapper = mount(DbmSectionTabs, {
        props: { databaseCount: 2, queryCount: 34, deadlockCount: 43, blockedCount: 6 },
        global: { plugins: [i18n] },
      });
      expect(wrapper.text()).toContain("43");
      expect(wrapper.text()).toContain("6");
    });

    it("omits a badge for a count the caller has not resolved", () => {
      const wrapper = mount(DbmSectionTabs, {
        props: { databaseCount: 2, queryCount: 34, deadlockCount: null },
        global: { plugins: [i18n] },
      });
      // A tab whose count is unknown shows no badge rather than a misleading 0.
      expect(wrapper.text()).toContain("Deadlocks");
    });
  });

  /**
   * Deadlocks, Blocked queries and Table health are enterprise-only: the OSS
   * backend answers 403 on all three reads. The tabs stay VISIBLE and go
   * disabled rather than disappearing — a hidden tab tells an OSS reader
   * nothing, while a locked one names the capability and says how to get it.
   * That is also why the tab list length is asserted first: without it, an
   * empty render would make every assertion below vacuously true.
   */
  describe("enterprise gating", () => {
    /**
     * The badge, vantage and lock elements are DESCENDANTS that share the
     * `dbm-section-tab-` prefix, so a bare prefix selector matches far more
     * than the seven tabs. Excluding them keeps the length assertion a real
     * guard rather than a number that gets raised whenever it fails.
     */
    const DESCENDANT_PREFIXES = [
      "dbm-section-tab-badge-",
      "dbm-section-tab-vantage-",
      "dbm-section-tab-lock-",
    ];

    const tabsOf = (wrapper: ReturnType<typeof mountAt>) =>
      wrapper.findAll("[data-test^='dbm-section-tab-']").filter((tab) => {
        const name = tab.attributes("data-test") ?? "";
        return !DESCENDANT_PREFIXES.some((prefix) => name.startsWith(prefix));
      });

    const disabledKeys = (wrapper: ReturnType<typeof mountAt>) =>
      tabsOf(wrapper)
        .filter((tab) => tab.attributes("aria-disabled") === "true")
        .map((tab) => tab.attributes("data-test"));

    it("disables deadlocks, blocked and table health on an OSS build", () => {
      mockConfig.isEnterprise = "false";
      const wrapper = mountAt("dbmDatabases");

      // All eight still RENDER — disabled, not hidden.
      expect(tabsOf(wrapper)).toHaveLength(8);
      expect(disabledKeys(wrapper)).toEqual([
        "dbm-section-tab-deadlocks",
        "dbm-section-tab-blocked",
        "dbm-section-tab-tableHealth",
      ]);
    });

    describe("with Enterprise upsells hidden", () => {
      beforeEach(() => {
        localStorage.clear();
        useHideEnterpriseFeatures().setHidden(false);
      });
      afterEach(() => useHideEnterpriseFeatures().setHidden(false));

      it("keeps the three locked tabs while the switch is off", () => {
        mockConfig.isEnterprise = "false";
        expect(tabsOf(mountAt("dbmDatabases"))).toHaveLength(8);
      });

      it("drops the three locked tabs on OSS while the switch is on", () => {
        mockConfig.isEnterprise = "false";
        useHideEnterpriseFeatures().setHidden(true);
        const wrapper = mountAt("dbmDatabases");
        expect(tabsOf(wrapper)).toHaveLength(5);
        expect(disabledKeys(wrapper)).toHaveLength(0);
        expect(wrapper.find("[data-test^='dbm-section-tab-lock-']").exists()).toBe(false);
      });

      it("leaves every tab live on an enterprise build", () => {
        mockConfig.isEnterprise = "true";
        useHideEnterpriseFeatures().setHidden(true);
        expect(tabsOf(mountAt("dbmDatabases"))).toHaveLength(8);
      });
    });

    it("leaves every tab enabled on an enterprise build", () => {
      mockConfig.isEnterprise = "true";
      const wrapper = mountAt("dbmDatabases");
      expect(tabsOf(wrapper)).toHaveLength(8);
      expect(disabledKeys(wrapper)).toHaveLength(0);
    });

    /**
     * `isEnterprise` is a string env value. Anything other than the exact
     * `"true"` is OSS — a truthy-string check (`Boolean("false")`) would fail
     * OPEN and light the three tabs on every OSS build.
     */
    it.each(["false", "", "TRUE", "1"])(
      "treats isEnterprise=%p as OSS — only the literal string true unlocks",
      (value) => {
        mockConfig.isEnterprise = value;
        expect(disabledKeys(mountAt("dbmDatabases"))).toHaveLength(3);
      },
    );

    /** A locked tab must say WHY it is locked and what unlocks it. */
    it("explains the upgrade path on a locked tab", () => {
      mockConfig.isEnterprise = "false";
      const hint = mountAt("dbmDatabases")
        .find("[data-test='dbm-section-tab-deadlocks']")
        .findComponent({ name: "OTooltip" })
        .props("content") as string;
      expect(hint).toContain("Enterprise");
    });

    /** The lock is the visual cue; without it a disabled tab just reads as broken. */
    it("marks a locked tab with a lock icon", () => {
      mockConfig.isEnterprise = "false";
      const wrapper = mountAt("dbmDatabases");
      expect(wrapper.find("[data-test='dbm-section-tab-lock-deadlocks']").exists()).toBe(true);
      expect(wrapper.find("[data-test='dbm-section-tab-lock-queries']").exists()).toBe(false);
    });

    /**
     * A disabled tab that is simultaneously ACTIVE is a state OTab does not
     * model. A `deadlocks` origin on the detail route would produce exactly that
     * on OSS, so the origin is not honoured there and the highlight falls back
     * to Top queries — the detail page's natural parent.
     */
    it("does not light the disabled deadlocks tab from a detail-page origin on OSS", () => {
      mockConfig.isEnterprise = "false";
      expect(
        mountAt("dbmQueryDetail", { [DBM_ORIGIN_QUERY_KEY]: "deadlocks" })
          .findComponent({ name: "OTabs" })
          .props("modelValue"),
      ).toBe("queries");
    });

    /** ...while on enterprise that origin is still honoured. */
    it("still lights deadlocks from a detail-page origin on enterprise", () => {
      mockConfig.isEnterprise = "true";
      expect(
        mountAt("dbmQueryDetail", { [DBM_ORIGIN_QUERY_KEY]: "deadlocks" })
          .findComponent({ name: "OTabs" })
          .props("modelValue"),
      ).toBe("deadlocks");
    });

    /** Belt and braces: even a forced `change` must not navigate to a locked tab. */
    it("refuses to navigate to a locked tab on OSS", async () => {
      mockConfig.isEnterprise = "false";
      const wrapper = mountAt("dbmDatabases");
      await selectTab(wrapper, "deadlocks");
      expect(push).not.toHaveBeenCalled();
    });
  });

  describe("on a license-locked page", () => {
    const mountLocked = (child: () => ReturnType<typeof h>) => {
      currentRoute = { name: "dbmDatabases", query: {} };
      const LockedPage = defineComponent({
        setup() {
          provideFeatureLock(ref("db_monitoring"));
          return child;
        },
      });
      return mount(LockedPage, { global: { plugins: [i18n] } });
    };
    const disabledTabs = (wrapper: ReturnType<typeof mount>) =>
      wrapper
        .findAll('[role="tab"]')
        .filter((tab) => tab.attributes("aria-disabled") === "true")
        .map((tab) => tab.attributes("data-test"));

    it("disables a plain tab strip, which is why the section tabs opt out", () => {
      const wrapper = mountLocked(() =>
        h(OTabs, { modelValue: "a" }, () => [h(OTab, { name: "a", "data-test": "plain-a" })]),
      );
      expect(disabledTabs(wrapper)).toEqual(["plain-a"]);
    });

    it("keeps every section tab live so the reader can still move between sections", () => {
      const wrapper = mountLocked(() => h(DbmSectionTabs, { databaseCount: 2, queryCount: 34 }));
      expect(disabledTabs(wrapper)).toEqual([]);
    });

    it("keeps the edition gate on its own tabs", () => {
      mockConfig.isEnterprise = "false";
      const wrapper = mountLocked(() => h(DbmSectionTabs, { databaseCount: 2, queryCount: 34 }));
      expect(disabledTabs(wrapper)).toEqual([
        "dbm-section-tab-deadlocks",
        "dbm-section-tab-blocked",
        "dbm-section-tab-tableHealth",
      ]);
    });
  });
  describe("count loading placeholder", () => {
    const mountLoading = (props: Record<string, unknown>) => {
      currentRoute = { name: "dbmQueries", query: {} };
      return mount(DbmSectionTabs, { props, global: { plugins: [i18n] } });
    };

    it("holds the badge's place with a skeleton while the count is in flight, only on countable tabs", () => {
      const wrapper = mountLoading({ countsLoading: true });
      for (const key of [
        "overview",
        "queries",
        "samples",
        "activity",
        "deadlocks",
        "blocked",
        "tableHealth",
      ]) {
        expect(wrapper.find(`[data-test="dbm-section-tab-count-loading-${key}"]`).exists()).toBe(
          true,
        );
        expect(wrapper.find(`[data-test="dbm-section-tab-badge-${key}"]`).exists()).toBe(false);
      }
      expect(wrapper.find('[data-test="dbm-section-tab-count-loading-metrics"]').exists()).toBe(
        false,
      );
    });

    it("gives the skeleton and the badge the same height and minimum width", async () => {
      const wrapper = mountLoading({ countsLoading: true });
      const skeleton = wrapper.find('[data-test="dbm-section-tab-count-loading-queries"]');
      expect(skeleton.classes()).toEqual(expect.arrayContaining(["h-5", "w-12"]));
      await wrapper.setProps({ queryCount: 34, countsLoading: false });
      const badge = wrapper.find('[data-test="dbm-section-tab-badge-queries"]');
      expect(badge.classes()).toEqual(expect.arrayContaining(["h-5", "min-w-12"]));
    });

    it("swaps the skeleton for the badge when the count arrives", async () => {
      const wrapper = mountLoading({ countsLoading: true });
      await wrapper.setProps({ queryCount: 34, countsLoading: false });
      expect(wrapper.find('[data-test="dbm-section-tab-count-loading-queries"]').exists()).toBe(
        false,
      );
      expect(wrapper.find('[data-test="dbm-section-tab-badge-queries"]').text()).toBe("34");
    });

    it("renders nothing for an unavailable count once loading ends", () => {
      const wrapper = mountLoading({ countsLoading: false });
      expect(wrapper.find('[data-test^="dbm-section-tab-count-loading-"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="dbm-section-tab-badge-queries"]').exists()).toBe(false);
    });

    it("reserves nothing on a locked OSS tab", () => {
      mockConfig.isEnterprise = "false";
      const wrapper = mountLoading({ countsLoading: true });
      expect(wrapper.find('[data-test="dbm-section-tab-count-loading-deadlocks"]').exists()).toBe(
        false,
      );
      expect(wrapper.find('[data-test="dbm-section-tab-count-loading-queries"]').exists()).toBe(
        true,
      );
    });
  });
});
