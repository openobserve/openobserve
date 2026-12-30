import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, it, expect, vi } from "vitest";
import { ref } from "vue";

import type { AssistantRuntime } from "@/composables/assistant/runtime";
import { setRuntimeHandle } from "@/composables/assistant/runtimeHandle";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";

import ShortcutCheatsheet from "../ShortcutCheatsheet.vue";
import { ShortcutManager } from "../manager";
import {
  getShortcutDef,
  getShortcutDisplay,
  SHORTCUT_MODULES,
  SHORTCUT_REGISTRY,
  type ShortcutCapabilities,
} from "../shortcutRegistry";
import enUS from "@/locales/languages/en-US.json";

const { runtimeLoaded } = vi.hoisted(() => ({ runtimeLoaded: vi.fn() }));

vi.mock("@/composables/assistant", () => {
  runtimeLoaded();
  return {};
});

const buildRuntime = () =>
  setRuntimeHandle({ capability: { assistantCanChat: ref(true) } } as unknown as AssistantRuntime);

const OSS: ShortcutCapabilities = {
  isEnterprise: false,
  isCloud: false,
  isMetaOrg: false,
  onlineEvalsEnabled: false,
  incidentsEnabled: false,
  modelPricingEnabled: false,
  rbacEnabled: false,
  aiEnabled: false,
  downtimesEnabled: false,
  cipherKeysEnabled: false,
  assistantCanChat: false,
};
const ENTERPRISE: ShortcutCapabilities = {
  isEnterprise: true,
  isCloud: false,
  isMetaOrg: true,
  onlineEvalsEnabled: true,
  incidentsEnabled: true,
  modelPricingEnabled: true,
  rbacEnabled: true,
  aiEnabled: true,
  downtimesEnabled: true,
  cipherKeysEnabled: true,
  assistantCanChat: true,
};
const CLOUD: ShortcutCapabilities = {
  isEnterprise: false,
  isCloud: true,
  isMetaOrg: true,
  onlineEvalsEnabled: true,
  incidentsEnabled: true,
  modelPricingEnabled: true,
  rbacEnabled: true,
  aiEnabled: true,
  downtimesEnabled: true,
  cipherKeysEnabled: true,
  assistantCanChat: true,
};

/** Mirrors ShortcutCheatsheet: a page shows unless its gate rejects the caps. */
function visiblePages(caps: ShortcutCapabilities): Set<string> {
  const pages = new Set<string>();
  for (const g of SHORTCUT_REGISTRY) {
    if (!g.visible || g.visible(caps)) pages.add(g.pageKey);
  }
  return pages;
}

/** A module shows only while at least one of its pages is visible. */
function visibleModuleTitles(caps: ShortcutCapabilities): string[] {
  const pages = visiblePages(caps);
  return SHORTCUT_MODULES.filter((m) => m.pages.some((p) => pages.has(p))).map(
    (m) => m.title ?? m.titleKey,
  );
}

/** Entry-level gate, mirroring ShortcutCheatsheet: an entry shows unless its own gate rejects the caps. */
function entryVisible(id: string, caps: ShortcutCapabilities): boolean {
  for (const g of SHORTCUT_REGISTRY) {
    const e = g.shortcuts.find((s) => s.id === id);
    if (e) return !e.visible || e.visible(caps);
  }
  throw new Error(`entry ${id} not registered`);
}

const GATED_IN_OSS = [
  "shortcuts.pages.aiDatasets",
  "shortcuts.pages.aiDatasetItems",
  "shortcuts.pages.aiQueues",
  "shortcuts.pages.aiQueueItems",
  "shortcuts.pages.aiPrompts",
  "shortcuts.pages.aiExperiments",
  "shortcuts.pages.aiExperimentResults",
  "shortcuts.pages.aiRemoteTasks",
  "shortcuts.pages.searchSchedulers",
  "shortcuts.pages.alertSources",
  "shortcuts.pages.alertIncidents",
  "shortcuts.pages.downtimes",
  "shortcuts.pages.pipelineDestinations",
  "shortcuts.pages.iamRoles",
  "shortcuts.pages.iamGroups",
  "shortcuts.pages.iamInvitations",
  "shortcuts.pages.regexPatterns",
  "shortcuts.pages.cipherKeys",
  "shortcuts.pages.llmProviders",
  "shortcuts.pages.aiToolsets",
  "shortcuts.pages.orgManagement",
  "shortcuts.pages.userManagement",
  "shortcuts.pages.actions",
  "shortcuts.pages.evalTemplates",
  "shortcuts.pages.scorers",
  "shortcuts.pages.evalJobs",
  "shortcuts.pages.scoreConfigs",
  "shortcuts.pages.runningQueries",
  "shortcuts.pages.securityRecord",
];

const OSS_PAGES = [
  "shortcuts.pages.global",
  "shortcuts.pages.logs",
  "shortcuts.pages.searchHistory",
  "shortcuts.pages.alerts",
  "shortcuts.pages.alertDestinations",
  "shortcuts.pages.alertTemplates",
  "shortcuts.pages.streams",
  "shortcuts.pages.pipelines",
  "shortcuts.pages.functions",
  "shortcuts.pages.reports",
  "shortcuts.pages.iamUsers",
  "shortcuts.pages.iamServiceAccounts",
  "shortcuts.pages.ingestionTokens",
  "shortcuts.pages.rumErrors",
];

describe("shortcut cheatsheet OSS gating", () => {
  it("hides every enterprise/cloud-only page on an OSS build", () => {
    const pages = visiblePages(OSS);
    for (const p of GATED_IN_OSS) expect(pages.has(p), `${p} leaked into OSS`).toBe(false);
  });

  it("keeps the core OSS pages visible on an OSS build", () => {
    const pages = visiblePages(OSS);
    for (const p of OSS_PAGES) expect(pages.has(p), `${p} missing from OSS`).toBe(true);
  });

  it("drops the fully-gated module chips on an OSS build", () => {
    const titles = visibleModuleTitles(OSS);
    expect(titles).not.toContain("shortcuts.modules.settings");
    expect(titles).not.toContain("shortcuts.modules.onlineEvals");
    expect(titles).not.toContain("shortcuts.modules.runningQueries");
    expect(titles).not.toContain("shortcuts.modules.actions");
    expect(titles).not.toContain("shortcuts.modules.security");
  });

  // Nodes is meta-org-only, not enterprise-only: OSS clusters too.
  it("shows Nodes in the meta org of an OSS build only", () => {
    expect(visiblePages({ ...OSS, isMetaOrg: true }).has("shortcuts.pages.nodes")).toBe(true);
    expect(visiblePages(OSS).has("shortcuts.pages.nodes")).toBe(false);
  });

  it("shows enterprise-only pages on enterprise and hides the cloud-only ones", () => {
    const pages = visiblePages(ENTERPRISE);
    for (const p of [
      "shortcuts.pages.regexPatterns",
      "shortcuts.pages.cipherKeys",
      "shortcuts.pages.nodes",
      "shortcuts.pages.searchSchedulers",
      "shortcuts.pages.aiToolsets",
      "shortcuts.pages.pipelineDestinations",
      "shortcuts.pages.runningQueries",
      "shortcuts.pages.securityRecord",
    ]) {
      expect(pages.has(p), `${p} should show on enterprise`).toBe(true);
    }
    // Cloud-only pages stay hidden on a pure enterprise build.
    expect(pages.has("shortcuts.pages.iamInvitations")).toBe(false);
    expect(pages.has("shortcuts.pages.orgManagement")).toBe(false);
    expect(pages.has("shortcuts.pages.userManagement")).toBe(false);
  });

  it("shows cloud-only pages on cloud and hides the enterprise-only ones", () => {
    const pages = visiblePages(CLOUD);
    expect(pages.has("shortcuts.pages.iamInvitations")).toBe(true);
    expect(pages.has("shortcuts.pages.orgManagement")).toBe(true);
    expect(pages.has("shortcuts.pages.userManagement")).toBe(true);
    expect(visiblePages({ ...CLOUD, isMetaOrg: false }).has("shortcuts.pages.userManagement")).toBe(
      false,
    );
    // Enterprise-only pages (incl. _meta-org cluster pages) stay hidden on cloud.
    for (const p of [
      "shortcuts.pages.regexPatterns",
      "shortcuts.pages.cipherKeys",
      "shortcuts.pages.nodes",
      "shortcuts.pages.searchSchedulers",
      "shortcuts.pages.aiToolsets",
      "shortcuts.pages.pipelineDestinations",
      "shortcuts.pages.runningQueries",
    ]) {
      expect(pages.has(p), `${p} should be hidden on cloud`).toBe(false);
    }
  });

  it("keeps flag-gated pages hidden on enterprise/cloud when their /config flag is off", () => {
    const entNoFlags: ShortcutCapabilities = {
      ...ENTERPRISE,
      onlineEvalsEnabled: false,
      incidentsEnabled: false,
      modelPricingEnabled: false,
    };
    const pages = visiblePages(entNoFlags);
    expect(pages.has("shortcuts.pages.scorers")).toBe(false);
    expect(pages.has("shortcuts.pages.alertIncidents")).toBe(false);
    // Alert Sources rides the same incidents gate — the nav only reaches it via Incidents.
    expect(pages.has("shortcuts.pages.alertSources")).toBe(false);
    // llmProviders follows online_evals_enabled; modelPricing follows model_pricing_enabled.
    expect(pages.has("shortcuts.pages.llmProviders")).toBe(false);
    expect(pages.has("shortcuts.pages.modelPricing")).toBe(false);
  });

  it("lists Model Pricing on an OSS build while model_pricing_enabled is on", () => {
    expect(
      visiblePages({ ...OSS, modelPricingEnabled: true }).has("shortcuts.pages.modelPricing"),
    ).toBe(true);
  });

  it("hides Downtimes on enterprise and cloud while downtimes_enabled is off", () => {
    expect(
      visiblePages({ ...ENTERPRISE, downtimesEnabled: false }).has("shortcuts.pages.downtimes"),
    ).toBe(false);
    expect(
      visiblePages({ ...CLOUD, downtimesEnabled: false }).has("shortcuts.pages.downtimes"),
    ).toBe(false);
    expect(visiblePages(ENTERPRISE).has("shortcuts.pages.downtimes")).toBe(true);
  });

  it("hides Cipher Keys on enterprise while cipher_keys_enabled is off, and on cloud always", () => {
    expect(
      visiblePages({ ...ENTERPRISE, cipherKeysEnabled: false }).has("shortcuts.pages.cipherKeys"),
    ).toBe(false);
    expect(visiblePages(ENTERPRISE).has("shortcuts.pages.cipherKeys")).toBe(true);
    expect(visiblePages(CLOUD).has("shortcuts.pages.cipherKeys")).toBe(false);
  });

  it("gates IAM Roles/Groups behind rbac_enabled on enterprise/cloud", () => {
    const entNoRbac: ShortcutCapabilities = { ...ENTERPRISE, rbacEnabled: false };
    const pages = visiblePages(entNoRbac);
    expect(pages.has("shortcuts.pages.iamRoles")).toBe(false);
    expect(pages.has("shortcuts.pages.iamGroups")).toBe(false);
  });

  it("gates cluster-scoped pages to the _meta org", () => {
    const entNonMeta = visiblePages({ ...ENTERPRISE, isMetaOrg: false });
    expect(entNonMeta.has("shortcuts.pages.nodes")).toBe(false);
    expect(entNonMeta.has("shortcuts.pages.runningQueries")).toBe(false);
    const cloudNonMeta = visiblePages({ ...CLOUD, isMetaOrg: false });
    expect(cloudNonMeta.has("shortcuts.pages.orgManagement")).toBe(false);
  });
});

describe("synthetics journey search shortcut", () => {
  it("registers syntheticsJourneyFocusSearch on /", () => {
    expect(getShortcutDef("syntheticsJourneyFocusSearch")).toMatchObject({
      key: "/",
      scope: "synthetics-journey",
      descriptionKey: "shortcuts.actions.focusSearch",
    });
    expect(visiblePages(ENTERPRISE).has("shortcuts.pages.syntheticsJourney")).toBe(true);
    expect(visiblePages(OSS).has("shortcuts.pages.syntheticsJourney")).toBe(true);
    expect(visiblePages(CLOUD).has("shortcuts.pages.syntheticsJourney")).toBe(true);
  });

  it("the cheatsheet modules include the synthetics journey page", () => {
    const synthetics = SHORTCUT_MODULES.find((m) => m.titleKey === "shortcuts.modules.synthetics");

    expect(synthetics).toBeDefined();
    expect(synthetics?.pages).toContain("shortcuts.pages.syntheticsJourney");
  });
});

describe("openOrgSwitcher (g o)", () => {
  const globalGroup = () => SHORTCUT_REGISTRY.find((g) => g.pageKey === "shortcuts.pages.global");

  it("E1 is a global g o entry listed in the cheatsheet on every edition", () => {
    expect(getShortcutDef("openOrgSwitcher")).toMatchObject({
      key: "g o",
      descriptionKey: "shortcuts.actions.openOrgSwitcher",
    });
    expect(globalGroup()?.scope).toBeUndefined();
    expect(globalGroup()?.shortcuts.map((e) => e.id)).toContain("openOrgSwitcher");
    for (const caps of [OSS, ENTERPRISE, CLOUD]) {
      expect(entryVisible("openOrgSwitcher", caps)).toBe(true);
      expect(visiblePages(caps).has("shortcuts.pages.global")).toBe(true);
    }
  });

  it("E1 conflicts with no other binding and no single g or o key", () => {
    const keys = SHORTCUT_REGISTRY.flatMap((g) =>
      g.shortcuts.flatMap((e) => [e.key, e.keyForMac, e.keyForWindows, ...(e.keys ?? [])]),
    ).filter(Boolean);
    expect(keys.filter((k) => k === "g o")).toHaveLength(1);
    expect(keys.filter((k) => k === "g" || k?.startsWith("g "))).toEqual(["g o"]);
  });

  it("E2 fires on g then o outside a text field and never inside one", () => {
    const def = getShortcutDef("openOrgSwitcher")!;
    const manager = new ShortcutManager();
    const handler = vi.fn();
    manager.register({ key: def.key!, handler, allowInInput: def.allowInInput });
    const press = (key: string, target: EventTarget) => {
      const e = new KeyboardEvent("keydown", { key, bubbles: true });
      Object.defineProperty(e, "target", { value: target });
      manager.handleKeyDown(e);
    };

    const field = document.createElement("input");
    document.body.appendChild(field);
    press("g", field);
    press("o", field);
    expect(handler).not.toHaveBeenCalled();

    press("g", document.body);
    press("o", document.body);
    expect(handler).toHaveBeenCalledOnce();
    field.remove();
  });
});

describe("row navigation entries (item 4a)", () => {
  const entry = (id: string) =>
    SHORTCUT_REGISTRY.flatMap((g) => g.shortcuts).find((e) => e.id === id);
  const groupOf = (id: string) =>
    SHORTCUT_REGISTRY.find((g) => g.shortcuts.some((e) => e.id === id));

  it("keeps every id unique across the registry", () => {
    const ids = SHORTCUT_REGISTRY.flatMap((g) => g.shortcuts.map((e) => e.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("binds a plain t to open the time range, once and in the Global group", () => {
    expect(getShortcutDef("timeRangeOpen")).toMatchObject({
      key: "t",
      descriptionKey: "shortcuts.actions.timeRangeOpen",
    });
    expect(groupOf("timeRangeOpen")?.pageKey).toBe("shortcuts.pages.global");
    expect(groupOf("timeRangeOpen")?.scope).toBeUndefined();
    const plainT = SHORTCUT_REGISTRY.flatMap((g) => g.shortcuts).filter((e) =>
      [e.key, ...(e.keys ?? []), e.keyForMac, e.keyForWindows].includes("t"),
    );
    expect(plainT.map((e) => e.id)).toEqual(["timeRangeOpen"]);
  });

  it("binds J/K in the logs and traces scopes", () => {
    expect(getShortcutDef("logsNextRow")).toMatchObject({ key: "j", scope: "logs" });
    expect(getShortcutDef("logsPrevRow")).toMatchObject({ key: "k", scope: "logs" });
    expect(getShortcutDef("tracesNextRow")).toMatchObject({ key: "j", scope: "traces" });
    expect(getShortcutDef("tracesPrevRow")).toMatchObject({ key: "k", scope: "traces" });
  });

  it("keeps the display-only rows keyless and unregisterable", () => {
    for (const id of ["logsRowFocusMove", "logsRowOpen", "logsDetailClose", "tracesRowOpen"]) {
      const e = entry(id);
      expect(e?.display).toBeTruthy();
      expect(e?.key ?? e?.keys ?? e?.keyForMac ?? e?.keyForWindows).toBeUndefined();
      expect(getShortcutDef(id)).toBeUndefined();
    }
    expect(groupOf("logsRowOpen")?.scope).toBe("logs");
    expect(groupOf("tracesRowOpen")?.scope).toBe("traces");
  });

  it("describes trace-detail J/K as visible-span steps", () => {
    expect(getShortcutDef("traceNextSpan")?.descriptionKey).toBe(
      "shortcuts.actions.traceNextVisibleSpan",
    );
    expect(getShortcutDef("tracePrevSpan")?.descriptionKey).toBe(
      "shortcuts.actions.tracePrevVisibleSpan",
    );
  });
});

describe("assistant entries", () => {
  it("shows the rows only while the assistant can chat, and never assistantClose", () => {
    expect(entryVisible("assistantOpen", ENTERPRISE)).toBe(true);
    expect(entryVisible("assistantOpen", { ...ENTERPRISE, assistantCanChat: false })).toBe(false);
    expect(entryVisible("assistantOpen", { ...ENTERPRISE, aiEnabled: false })).toBe(false);
    expect(entryVisible("assistantClose", ENTERPRISE)).toBe(false);
    expect(visibleModuleTitles(ENTERPRISE)).toContain("shortcuts.modules.assistant");
  });

  it("binds the chords of 10 §6.1 with their scopes and input flags", () => {
    expect(getShortcutDef("assistantOpen")).toMatchObject({
      keyForWindows: "ctrl+i",
      keyForMac: "meta+i",
      skipInInput: false,
      scope: undefined,
    });
    expect(getShortcutDef("assistantClose")).toMatchObject({
      key: "escape",
      scope: "assistant",
      allowInInput: true,
    });
    expect(getShortcutDef("assistantHistory")).toMatchObject({
      keyForWindows: "ctrl+shift+k",
      keyForMac: "meta+shift+k",
      scope: undefined,
      allowInInput: true,
    });
    expect(getShortcutDef("assistantNewChat")).toMatchObject({
      keyForWindows: "ctrl+shift+o",
      keyForMac: "meta+shift+o",
      scope: undefined,
      allowInInput: true,
    });
    expect(getShortcutDef("assistantHelper")).toBeUndefined();
    expect(getShortcutDef("assistantGoToAnswer")).toMatchObject({
      keyForWindows: "ctrl+up",
      keyForMac: "meta+up",
      scope: "assistantComposer",
    });
    expect(getShortcutDef("editorTabFocusMode")).toMatchObject({
      keyForWindows: "ctrl+m",
      keyForMac: "ctrl+shift+m",
      scope: "editor",
    });
    for (const id of [
      "assistantComposerSend",
      "assistantComposerNewline",
      "assistantComposerNewlineMod",
      "assistantComposerRecall",
      "assistantComposerDictate",
    ])
      expect(getShortcutDef(id), id).toBeUndefined();
  });
});

describe("getShortcutDisplay (K1)", () => {
  it("shows the Mac binding of a pair that is not the plain Ctrl→⌘ swap", () => {
    expect(getShortcutDisplay("editorTabFocusMode", true)).toBe("control+shift+m");
    expect(getShortcutDisplay("editorTabFocusMode", false)).toBe("ctrl+m");
  });

  it("keeps the shared form when the Mac binding only swaps Ctrl for ⌘, in any order", () => {
    expect(getShortcutDisplay("assistantOpen", true)).toBe("ctrl+i");
    const redo = SHORTCUT_REGISTRY.flatMap((g) => g.shortcuts).find(
      (e) => e.keyForWindows === "ctrl+shift+z" && e.keyForMac === "shift+meta+z",
    );
    expect(getShortcutDisplay(redo!.id, true)).toBe("ctrl+shift+z");
  });
});

describe("cheatsheet with the assistant", () => {
  afterEach(() => {
    setRuntimeHandle(null);
    document.body.innerHTML = "";
  });

  it("names the product through {product} once the runtime exists, without loading it", async () => {
    store.state.zoConfig = { ...store.state.zoConfig, ai_enabled: true };
    const wrapper = mount(ShortcutCheatsheet, {
      props: { open: true },
      attachTo: document.body,
      global: { plugins: [store, i18n] },
    });
    await flushPromises();
    expect(document.body.textContent).not.toContain(`Open ${enUS.brand.autobot}`);
    expect(runtimeLoaded).not.toHaveBeenCalled();
    buildRuntime();
    await flushPromises();
    expect(document.body.textContent).toContain(`Open ${enUS.brand.autobot}`);
    expect(document.body.textContent).toContain(`${enUS.brand.autobot} composer`);
    expect(document.body.textContent).not.toContain("{product}");
    wrapper.unmount();
  });

  it("renders the Threads bar chord as modifiers plus a period, not a sequence", async () => {
    buildRuntime();
    store.state.zoConfig = { ...store.state.zoConfig, ai_enabled: true };
    const wrapper = mount(ShortcutCheatsheet, {
      props: { open: true },
      attachTo: document.body,
      global: { plugins: [store, i18n] },
    });
    await flushPromises();
    const row = () =>
      document.querySelector('[data-test="shortcut-cheatsheet-row-threadsBarOpen"]');
    await vi.waitFor(() => expect(row()).not.toBeNull());
    const keys = [...row()!.querySelectorAll("kbd")].map((k) => k.textContent?.trim());
    expect(keys.at(-1)).toBe(".");
    expect(keys).toHaveLength(3);
    expect(row()!.textContent).not.toContain("then");
    wrapper.unmount();
  });
});

describe("alert editor paging entries", () => {
  it("are gone, since the alert form does not snap", () => {
    expect(SHORTCUT_REGISTRY.find((g) => g.scope === "sectioned-form")).toBeUndefined();
    expect(getShortcutDef("sectionedFormNextStop")).toBeUndefined();
    expect(SHORTCUT_MODULES.flatMap((m) => m.pages)).not.toContain("shortcuts.pages.alertEditor");
  });
});
