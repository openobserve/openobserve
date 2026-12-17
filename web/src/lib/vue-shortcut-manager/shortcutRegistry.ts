// Copyright 2026 OpenObserve Inc.

import { shallowRef } from "vue";

import { isMacOS } from "@/utils/keyboardShortcuts";
import type { I18nKey } from "@/types/i18n";
/**
 * Single source of truth for every keyboard shortcut in the app.
 *
 * Each entry carries:
 *  - a stable `id` — used by `useShortcuts([{ id, handler }])` to register the
 *    shortcut, by the cheatsheet to list it, and by unit / e2e tests to look it
 *    up (see `getShortcutDef`). Ids are unique across the whole registry.
 *  - the real registration key(s). Platform handling is explicit:
 *      • `key`            — same combo on every platform (e.g. "r", "/", "escape")
 *      • `keyForWindows` + `keyForMac` — platform-specific pair (Ctrl ↔ ⌘)
 *      • `keys`           — several equivalent bindings (e.g. ["j", "down"])
 *    Entries with none of these are display-only (handled by another mechanism
 *    such as the table-row keys in `OTableBodyRow` or panel-hover keys in
 *    `PanelContainer`) and only appear in the cheatsheet.
 *  - `descriptionKey` — i18n key under shortcuts.actions.*
 *  - optional `display` — cheatsheet label when it isn't derivable from the key
 *    (multi-binding rows and display-only rows).
 *
 * To add a shortcut:
 *  1. Add the i18n key to en.json under shortcuts.pages / shortcuts.actions
 *  2. Add an entry here with a unique `id`
 *  3. Register it in the component with useShortcuts([{ id, handler }])
 */

export interface ShortcutEntry {
  /** Stable, globally-unique id. */
  id: string;
  /** i18n key under shortcuts.actions.* */
  descriptionKey: I18nKey;
  /** Same combo on every platform. */
  key?: string;
  /** Platform-specific combo (Windows / Linux). Pairs with `keyForMac`. */
  keyForWindows?: string;
  /** Platform-specific combo (macOS). Pairs with `keyForWindows`. */
  keyForMac?: string;
  /** Multiple equivalent bindings (e.g. j and ArrowDown both move down). */
  keys?: string[];
  /** Cheatsheet label override — only when not derivable from the key(s). */
  display?: string;
  /** Fire even while a text input has focus (see `Shortcut.allowInInput`). */
  allowInInput?: boolean;
  /** Never fire while a text input has focus, even as a modifier combo (see `Shortcut.skipInInput`). */
  skipInInput?: boolean;
  /** Fire even while focus is inside a dialog or drawer (see `Shortcut.allowInDialog`). */
  allowInDialog?: boolean;
  /** Hide this entry in the cheatsheet unless the edition/config exposes it. */
  visible?: (caps: ShortcutCapabilities) => boolean;
}

export interface ShortcutGroup {
  /** i18n key under shortcuts.pages.* */
  pageKey: I18nKey;
  /** Manager scope shared by this group's registerable shortcuts (omit = global). */
  scope?: string;
  /** Hide this page in the cheatsheet unless the edition/config exposes the feature. */
  visible?: (caps: ShortcutCapabilities) => boolean;
  shortcuts: ShortcutEntry[];
}

/** Runtime edition + org scope + `/config` flags that gate feature-specific pages. */
export interface ShortcutCapabilities {
  isEnterprise: boolean;
  isCloud: boolean;
  isMetaOrg: boolean;
  onlineEvalsEnabled: boolean;
  incidentsEnabled: boolean;
  modelPricingEnabled: boolean;
  rbacEnabled: boolean;
  aiEnabled: boolean;
  downtimesEnabled: boolean;
  cipherKeysEnabled: boolean;
  /** `useAssistantCapability().assistantCanChat`. */
  assistantCanChat: boolean;
}

export interface ShortcutModule {
  /** i18n key under shortcuts.modules.* */
  titleKey: I18nKey;
  /**
   * Literal title, used INSTEAD of `titleKey` when the name must not be translated.
   * Acronyms only: "RUM" and "IAM" came back from the translator as "RON"/"RHUM"
   * (the drink) and "SOY YO" ("I am me").
   */
  title?: string;
  /** pageKeys (ShortcutGroup.pageKey) grouped under this module, in display order */
  pages: I18nKey[];
}

// Gates mirror each feature's own route guard, so the cheatsheet never lists a page OSS cannot reach.
const enterprise = (c: ShortcutCapabilities) => c.isEnterprise;
const cloud = (c: ShortcutCapabilities) => c.isCloud;
const enterpriseOrCloud = (c: ShortcutCapabilities) => c.isEnterprise || c.isCloud;
const incidents = (c: ShortcutCapabilities) => enterpriseOrCloud(c) && c.incidentsEnabled;
const onlineEvals = (c: ShortcutCapabilities) => enterpriseOrCloud(c) && c.onlineEvalsEnabled;
const modelPricing = (c: ShortcutCapabilities) => c.modelPricingEnabled;
const rbac = (c: ShortcutCapabilities) => enterpriseOrCloud(c) && c.rbacEnabled;
const downtimes = (c: ShortcutCapabilities) => enterpriseOrCloud(c) && c.downtimesEnabled;
const cipherKeys = (c: ShortcutCapabilities) => enterprise(c) && c.cipherKeysEnabled;
const assistantChat = (c: ShortcutCapabilities) => c.aiEnabled && c.assistantCanChat;
const dictationReady = shallowRef(false);
// Cluster-scoped admin surfaces only render inside the _meta org.
const metaAdmin = (c: ShortcutCapabilities) => c.isEnterprise && c.isMetaOrg;
const cloudMetaAdmin = (c: ShortcutCapabilities) => c.isCloud && c.isMetaOrg;
// Nodes is self-hosted, not enterprise-only: OSS clusters too (see the `nodes` feature gate).
const selfHostedMetaAdmin = (c: ShortcutCapabilities) =>
  (c.isEnterprise || !c.isCloud) && c.isMetaOrg;

/**
 * Groups the flat SHORTCUT_REGISTRY into modules for the cheatsheet. Each module
 * is one chip + one block in the listing; its `pages` render as sub-sections.
 */
export const SHORTCUT_MODULES: ShortcutModule[] = [
  {
    titleKey: "shortcuts.modules.global",
    pages: ["shortcuts.pages.global", "shortcuts.pages.home"],
  },
  {
    titleKey: "shortcuts.modules.assistant",
    pages: [
      "shortcuts.pages.assistant",
      "shortcuts.pages.assistantComposer",
      "shortcuts.pages.queryEditor",
    ],
  },
  {
    titleKey: "shortcuts.modules.logs",
    pages: [
      "shortcuts.pages.logs",
      "shortcuts.pages.searchSchedulers",
      "shortcuts.pages.searchHistory",
    ],
  },
  {
    titleKey: "shortcuts.modules.dashboards",
    pages: [
      "shortcuts.pages.dashboardsList",
      "shortcuts.pages.dashboards",
      "shortcuts.pages.dashboardsPanel",
      "shortcuts.pages.dashboardTvPlaylist",
      "shortcuts.pages.panelEditor",
    ],
  },
  { titleKey: "shortcuts.modules.metrics", pages: ["shortcuts.pages.metrics"] },
  {
    titleKey: "shortcuts.modules.traces",
    pages: ["shortcuts.pages.traces", "shortcuts.pages.traceDetail", "shortcuts.pages.sessions"],
  },
  {
    titleKey: "shortcuts.modules.alerts",
    pages: [
      "shortcuts.pages.alerts",
      "createStarter.shortcuts.page",
      "shortcuts.pages.alertDestinations",
      "shortcuts.pages.alertSources",
      "shortcuts.pages.alertTemplates",
      "shortcuts.pages.alertIncidents",
      "shortcuts.pages.downtimes",
    ],
  },
  {
    titleKey: "shortcuts.modules.oncall",
    pages: ["shortcuts.pages.oncall", "shortcuts.pages.oncallDetail"],
  },
  { titleKey: "shortcuts.modules.streams", pages: ["shortcuts.pages.streams"] },
  {
    titleKey: "shortcuts.modules.pipelines",
    pages: ["shortcuts.pages.pipelines", "shortcuts.pages.pipelineDestinations"],
  },
  {
    titleKey: "shortcuts.modules.functions",
    pages: ["shortcuts.pages.functions", "shortcuts.pages.enrichmentTables"],
  },
  { titleKey: "shortcuts.modules.reports", pages: ["shortcuts.pages.reports"] },
  { titleKey: "shortcuts.modules.synthetics", pages: ["shortcuts.pages.syntheticsJourney"] },
  { titleKey: "shortcuts.modules.kubernetes", pages: ["shortcuts.pages.kubernetes"] },
  {
    titleKey: "shortcuts.modules.fleet",
    pages: ["shortcuts.pages.fleetOverview", "shortcuts.pages.fleetConfigEditor"],
  },
  {
    titleKey: "shortcuts.modules.iam",
    title: "IAM",
    pages: [
      "shortcuts.pages.iamUsers",
      "shortcuts.pages.iamRoles",
      "shortcuts.pages.iamGroups",
      "shortcuts.pages.iamServiceAccounts",
      "shortcuts.pages.ingestionTokens",
      "shortcuts.pages.iamInvitations",
      "shortcuts.pages.iamOrganizations",
    ],
  },
  {
    titleKey: "shortcuts.modules.settings",
    pages: [
      "shortcuts.pages.regexPatterns",
      "shortcuts.pages.cipherKeys",
      "shortcuts.pages.nodes",
      "shortcuts.pages.modelPricing",
      "shortcuts.pages.modelPricingGaps",
      "shortcuts.pages.llmProviders",
      "shortcuts.pages.aiToolsets",
      "shortcuts.pages.orgManagement",
      "shortcuts.pages.userManagement",
    ],
  },
  {
    titleKey: "shortcuts.modules.actions",
    pages: ["shortcuts.pages.actions"],
  },
  {
    titleKey: "shortcuts.modules.rum",
    title: "RUM",
    pages: [
      "shortcuts.pages.rumErrors",
      "shortcuts.pages.rumSessions",
      "shortcuts.pages.sourceMaps",
    ],
  },
  {
    titleKey: "shortcuts.modules.onlineEvals",
    pages: [
      "shortcuts.pages.evalTemplates",
      "shortcuts.pages.quality",
      "shortcuts.pages.scorers",
      "shortcuts.pages.evalJobs",
      "shortcuts.pages.scoreConfigs",
    ],
  },
  {
    titleKey: "shortcuts.modules.aiObservability",
    pages: [
      "shortcuts.pages.aiPrompts",
      "shortcuts.pages.aiDatasets",
      "shortcuts.pages.aiDatasetItems",
      "shortcuts.pages.aiQueues",
      "shortcuts.pages.aiQueueItems",
      "shortcuts.pages.aiExperiments",
      "shortcuts.pages.aiExperimentResults",
      "shortcuts.pages.aiRemoteTasks",
    ],
  },
  {
    titleKey: "shortcuts.modules.runningQueries",
    pages: ["shortcuts.pages.runningQueries"],
  },
  { titleKey: "shortcuts.modules.security", pages: ["shortcuts.pages.securityRecord"] },
];

export const SHORTCUT_REGISTRY: ShortcutGroup[] = [
  {
    pageKey: "shortcuts.pages.securityRecord",
    scope: "security-record",
    visible: enterprise,
    shortcuts: [
      {
        id: "securityRecordNext",
        key: "j",
        descriptionKey: "shortcuts.actions.securityRecordNext",
      },
      {
        id: "securityRecordPrev",
        key: "k",
        descriptionKey: "shortcuts.actions.securityRecordPrev",
      },
    ],
  },
  // ── Global ──────────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.global",
    shortcuts: [
      {
        id: "commandPalette",
        keyForWindows: "ctrl+k",
        keyForMac: "meta+k",
        descriptionKey: "commandPalette.globalShortcut",
        allowInInput: true,
      },
      { id: "openCheatsheet", key: "shift+?", descriptionKey: "shortcuts.actions.openCheatsheet" },
      { id: "closeDialog", key: "escape", descriptionKey: "shortcuts.actions.closeDialog" },
      { id: "openOrgSwitcher", key: "g o", descriptionKey: "shortcuts.actions.openOrgSwitcher" },
      { id: "timeRangeOpen", key: "t", descriptionKey: "shortcuts.actions.timeRangeOpen" },
      {
        id: "assistantOpen",
        keyForWindows: "ctrl+i",
        keyForMac: "meta+i",
        descriptionKey: "shortcuts.actions.assistantOpen",
        // Deliberate: it opens or focuses the assistant from any field (constraint 37).
        skipInInput: false,
        visible: assistantChat,
      },
      {
        // Global like assistantOpen: a scope here would outrank, and silence, every page scope.
        // Accepted: the Kubernetes page's palette keeps meta+shift+k, and Firefox claims ctrl+shift+k.
        id: "assistantHistory",
        keyForWindows: "ctrl+shift+k",
        keyForMac: "meta+shift+k",
        descriptionKey: "shortcuts.actions.assistantHistory",
        allowInInput: true,
        visible: assistantChat,
      },
      {
        id: "assistantNewChat",
        keyForWindows: "ctrl+shift+o",
        keyForMac: "meta+shift+o",
        descriptionKey: "shortcuts.actions.assistantNewChat",
        allowInInput: true,
        visible: assistantChat,
      },
      {
        id: "threadsBarOpen",
        // Shift turns the period into ">" in the key the browser reports.
        keyForWindows: "ctrl+shift+>",
        keyForMac: "meta+shift+>",
        descriptionKey: "shortcuts.actions.threadsBarOpen",
        allowInInput: true,
        visible: assistantChat,
      },
    ],
  },

  // ── Home ────────────────────────────────────────────────────────────────
  // No scope: acquiring one would hide the assistant scope's chords on Home; HomeView binds it only while the AI tab shows.
  {
    pageKey: "shortcuts.pages.home",
    shortcuts: [
      {
        id: "homeFocusAsk",
        key: "/",
        descriptionKey: "shortcuts.actions.homeFocusAsk",
      },
    ],
  },

  // ── O2 Assistant ────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.assistant",
    scope: "assistant",
    visible: assistantChat,
    shortcuts: [
      {
        id: "assistantClose",
        key: "escape",
        descriptionKey: "shortcuts.actions.assistantClose",
        allowInInput: true,
        visible: () => false,
      },
    ],
  },

  // ── O2 Assistant — composer (the composer's own keydown acts first, so IME is seen) ──
  {
    pageKey: "shortcuts.pages.assistantComposer",
    scope: "assistantComposer",
    visible: assistantChat,
    shortcuts: [
      {
        id: "assistantComposerSend",
        display: "enter",
        descriptionKey: "shortcuts.actions.assistantComposerSend",
        visible: assistantChat,
      },
      {
        id: "assistantComposerSendWindow",
        display: "alt+enter",
        descriptionKey: "shortcuts.actions.assistantComposerSendWindow",
        visible: assistantChat,
      },
      {
        id: "assistantComposerNewline",
        display: "shift+enter",
        descriptionKey: "shortcuts.actions.assistantComposerNewline",
        visible: assistantChat,
      },
      {
        id: "assistantComposerNewlineMod",
        display: "ctrl+enter",
        descriptionKey: "shortcuts.actions.assistantComposerNewline",
        visible: assistantChat,
      },
      {
        id: "assistantComposerRecall",
        display: "up",
        descriptionKey: "shortcuts.actions.assistantComposerRecall",
        visible: assistantChat,
      },
      {
        id: "assistantComposerDictate",
        display: "ctrl+shift+d",
        descriptionKey: "shortcuts.actions.assistantComposerDictateToggle",
        visible: (caps) => assistantChat(caps) && dictationReady.value,
      },
      {
        id: "assistantGoToAnswer",
        keyForWindows: "ctrl+up",
        keyForMac: "meta+up",
        descriptionKey: "shortcuts.actions.assistantGoToAnswer",
        visible: assistantChat,
      },
    ],
  },

  // ── Query editor (Monaco binds these itself, so the editor wins while typing) ──
  {
    pageKey: "shortcuts.pages.queryEditor",
    scope: "editor",
    visible: assistantChat,
    shortcuts: [
      {
        id: "editorTabFocusMode",
        keyForWindows: "ctrl+m",
        keyForMac: "ctrl+shift+m",
        descriptionKey: "shortcuts.actions.editorTabFocusMode",
        visible: assistantChat,
      },
    ],
  },

  // ── Logs ────────────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.logs",
    scope: "logs",
    shortcuts: [
      {
        id: "logsRunQuery",
        keyForWindows: "ctrl+enter",
        keyForMac: "meta+enter",
        descriptionKey: "shortcuts.actions.logsRunQuery",
      },
      { id: "logsRefresh", key: "r", descriptionKey: "shortcuts.actions.logsRefresh" },
      {
        id: "logsToggleHistogram",
        key: "h",
        descriptionKey: "shortcuts.actions.logsToggleHistogram",
      },
      {
        id: "logsToggleSidebar",
        keyForWindows: "ctrl+/",
        keyForMac: "meta+/",
        descriptionKey: "shortcuts.actions.logsToggleSidebar",
      },
      {
        id: "logsSearchHistory",
        keyForWindows: "ctrl+h",
        keyForMac: "meta+h",
        descriptionKey: "shortcuts.actions.logsSearchHistory",
      },
      { id: "logsFocusQuery", key: "/", descriptionKey: "shortcuts.actions.focusQuery" },
      { id: "logsSaveView", key: "s", descriptionKey: "shortcuts.actions.logsSaveView" },
      {
        id: "logsExport",
        keyForWindows: "ctrl+shift+d",
        keyForMac: "meta+shift+d",
        descriptionKey: "shortcuts.actions.logsExport",
      },
      // J/K also step through rows while the row-detail drawer is open.
      {
        id: "logsNextRow",
        key: "j",
        descriptionKey: "shortcuts.actions.logsNextRow",
        allowInDialog: true,
      },
      {
        id: "logsPrevRow",
        key: "k",
        descriptionKey: "shortcuts.actions.logsPrevRow",
        allowInDialog: true,
      },
      {
        id: "logsRowFocusMove",
        display: "↑ / ↓",
        descriptionKey: "shortcuts.actions.logsRowFocusMove",
      },
      { id: "logsRowOpen", display: "enter", descriptionKey: "shortcuts.actions.logsRowOpen" },
      {
        id: "logsDetailClose",
        display: "escape",
        descriptionKey: "shortcuts.actions.logsDetailClose",
      },
    ],
  },

  // ── Dashboards (list) ───────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.dashboardsList",
    scope: "dashboards-list",
    shortcuts: [
      { id: "dashboardsListAdd", key: "n", descriptionKey: "shortcuts.actions.dashboardsListAdd" },
      {
        id: "dashboardsListImport",
        key: "i",
        descriptionKey: "shortcuts.actions.dashboardsListImport",
      },
      {
        id: "dashboardsListRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.dashboardsListRefresh",
      },
      {
        id: "dashboardsListFocusSearch",
        key: "/",
        descriptionKey: "shortcuts.actions.focusSearch",
      },
      {
        id: "dashboardsListRowDuplicate",
        display: "d",
        descriptionKey: "shortcuts.actions.tableRowDuplicate",
      },
      {
        id: "dashboardsListRowDelete",
        display: "del / ⌫",
        descriptionKey: "shortcuts.actions.tableRowDelete",
      },
    ],
  },

  // ── Dashboard view ──────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.dashboards",
    scope: "dashboard",
    shortcuts: [
      { id: "dashboardAddPanel", key: "n", descriptionKey: "shortcuts.actions.dashboardAddPanel" },
      { id: "dashboardRefresh", key: "r", descriptionKey: "shortcuts.actions.dashboardRefresh" },
      {
        id: "dashboardSave",
        keyForWindows: "ctrl+s",
        keyForMac: "meta+s",
        descriptionKey: "shortcuts.actions.dashboardSave",
      },
      // The manager builds combos as ctrl, shift, alt, meta, so the Mac redo is shift+meta.
      {
        id: "dashboardLayoutUndo",
        keyForWindows: "ctrl+z",
        keyForMac: "meta+z",
        descriptionKey: "shortcuts.actions.dashboardLayoutUndo",
        skipInInput: true,
      },
      {
        id: "dashboardLayoutRedo",
        keyForWindows: "ctrl+shift+z",
        keyForMac: "shift+meta+z",
        descriptionKey: "shortcuts.actions.dashboardLayoutRedo",
        skipInInput: true,
      },
      {
        id: "dashboardLayoutExit",
        key: "escape",
        descriptionKey: "shortcuts.actions.dashboardLayoutExit",
      },
      {
        id: "dashboardKioskExit",
        key: "escape",
        descriptionKey: "shortcuts.actions.dashboardKioskExit",
      },
      {
        id: "dashboardFullscreen",
        key: "f",
        descriptionKey: "shortcuts.actions.dashboardFullscreen",
      },
      { id: "dashboardExport", key: "x", descriptionKey: "shortcuts.actions.dashboardExport" },
    ],
  },

  // ── Dashboard TV playlist ────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.dashboardTvPlaylist",
    scope: "dashboard-tv",
    shortcuts: [
      {
        id: "dashboardPlaylistPrev",
        key: "left",
        display: "←",
        descriptionKey: "shortcuts.actions.dashboardPlaylistPrev",
      },
      {
        id: "dashboardPlaylistNext",
        key: "right",
        display: "→",
        descriptionKey: "shortcuts.actions.dashboardPlaylistNext",
      },
      {
        id: "dashboardPlaylistPause",
        key: "space",
        descriptionKey: "shortcuts.actions.dashboardPlaylistPause",
      },
      {
        id: "dashboardPlaylistExit",
        key: "escape",
        descriptionKey: "shortcuts.actions.dashboardPlaylistExit",
      },
    ],
  },

  // ── Dashboard panel (hover — handled by PanelContainer, display-only) ────
  {
    pageKey: "shortcuts.pages.dashboardsPanel",
    shortcuts: [
      { id: "panelView", display: "v", descriptionKey: "shortcuts.actions.panelView" },
      {
        id: "panelQueryInspector",
        display: "i",
        descriptionKey: "shortcuts.actions.panelQueryInspector",
      },
      { id: "panelEdit", display: "e", descriptionKey: "shortcuts.actions.panelEdit" },
      { id: "panelDuplicate", display: "d", descriptionKey: "shortcuts.actions.panelDuplicate" },
      { id: "panelDelete", display: "del / ⌫", descriptionKey: "shortcuts.actions.panelDelete" },
    ],
  },

  // ── Panel Editor ─────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.panelEditor",
    scope: "panel-editor",
    shortcuts: [
      {
        id: "panelEditorRun",
        keyForWindows: "ctrl+enter",
        keyForMac: "meta+enter",
        descriptionKey: "shortcuts.actions.panelEditorRun",
      },
      {
        id: "panelEditorSave",
        keyForWindows: "ctrl+s",
        keyForMac: "meta+s",
        descriptionKey: "shortcuts.actions.panelEditorSave",
      },
      {
        id: "panelEditorBack",
        key: "alt+left",
        descriptionKey: "shortcuts.actions.panelEditorBack",
      },
      {
        id: "panelEditorQueryInspector",
        key: "i",
        descriptionKey: "shortcuts.actions.panelEditorQueryInspector",
      },
    ],
  },

  // ── Metrics ─────────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.metrics",
    scope: "metrics",
    shortcuts: [
      {
        id: "metricsRunQuery",
        keyForWindows: "ctrl+enter",
        keyForMac: "meta+enter",
        descriptionKey: "shortcuts.actions.metricsRunQuery",
      },
      { id: "metricsRefresh", key: "r", descriptionKey: "shortcuts.actions.metricsRefresh" },
      { id: "metricsFocusQuery", key: "/", descriptionKey: "shortcuts.actions.focusQuery" },
      {
        id: "metricsAddToDashboard",
        key: "d",
        descriptionKey: "shortcuts.actions.metricsAddToDashboard",
      },
      { id: "metricsCopyUrl", key: "c", descriptionKey: "shortcuts.actions.metricsCopyUrl" },
    ],
  },

  // ── Traces ──────────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.traces",
    scope: "traces",
    shortcuts: [
      {
        id: "tracesSearch",
        keyForWindows: "ctrl+enter",
        keyForMac: "meta+enter",
        descriptionKey: "shortcuts.actions.tracesSearch",
      },
      { id: "tracesRefresh", key: "r", descriptionKey: "shortcuts.actions.tracesRefresh" },
      { id: "tracesFocusQuery", key: "/", descriptionKey: "shortcuts.actions.focusQuery" },
      {
        id: "tracesCopyUrl",
        keyForWindows: "ctrl+shift+c",
        keyForMac: "meta+shift+c",
        descriptionKey: "shortcuts.actions.tracesCopyUrl",
      },
      { id: "tracesNextRow", key: "j", descriptionKey: "shortcuts.actions.tracesNextRow" },
      { id: "tracesPrevRow", key: "k", descriptionKey: "shortcuts.actions.tracesPrevRow" },
      { id: "tracesRowOpen", display: "enter", descriptionKey: "shortcuts.actions.tracesRowOpen" },
    ],
  },

  // ── Trace Detail ─────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.traceDetail",
    scope: "trace-detail",
    // Trace details is also embedded in drawers (log detail, service side panel), where these must work.
    shortcuts: [
      {
        id: "traceNextSpan",
        keys: ["j", "down"],
        display: "J / ↓",
        descriptionKey: "shortcuts.actions.traceNextVisibleSpan",
        allowInDialog: true,
      },
      {
        id: "tracePrevSpan",
        keys: ["k", "up"],
        display: "K / ↑",
        descriptionKey: "shortcuts.actions.tracePrevVisibleSpan",
        allowInDialog: true,
      },
    ],
  },

  // ── Alerts ──────────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.alerts",
    scope: "alerts",
    shortcuts: [
      { id: "alertsCreate", key: "n", descriptionKey: "shortcuts.actions.alertsCreate" },
      { id: "alertsImport", key: "i", descriptionKey: "shortcuts.actions.alertsImport" },
      { id: "alertsRefresh", key: "r", descriptionKey: "shortcuts.actions.alertsRefresh" },
      { id: "alertsFocusSearch", key: "/", descriptionKey: "shortcuts.actions.focusSearch" },
      { id: "alertsRowEdit", display: "e", descriptionKey: "shortcuts.actions.tableRowEdit" },
      {
        id: "alertsRowDuplicate",
        display: "d",
        descriptionKey: "shortcuts.actions.tableRowDuplicate",
      },
      { id: "alertsRowPause", display: "p", descriptionKey: "shortcuts.actions.tableRowPause" },
      { id: "alertsRowExport", display: "x", descriptionKey: "shortcuts.actions.tableRowExport" },
      {
        id: "alertsRowDelete",
        display: "del / ⌫",
        descriptionKey: "shortcuts.actions.tableRowDelete",
      },
    ],
  },

  // ── New-item starter (open popover only) ────────────────────────────────
  {
    pageKey: "createStarter.shortcuts.page",
    scope: "create-starter",
    shortcuts: [
      {
        id: "createStarterSwitchPane",
        keyForWindows: "ctrl+.",
        keyForMac: "meta+.",
        descriptionKey: "createStarter.shortcuts.switchPane",
      },
    ],
  },

  // ── Alert Destinations ──────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.alertDestinations",
    scope: "alert-destinations",
    shortcuts: [
      {
        id: "alertDestinationsAdd",
        key: "n",
        descriptionKey: "shortcuts.actions.alertDestinationsAdd",
      },
      {
        id: "alertDestinationsRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.alertDestinationsRefresh",
      },
      {
        id: "alertDestinationsFocusSearch",
        key: "/",
        descriptionKey: "shortcuts.actions.focusSearch",
      },
      {
        id: "alertDestinationsRowEdit",
        display: "e",
        descriptionKey: "shortcuts.actions.tableRowEdit",
      },
      {
        id: "alertDestinationsRowExport",
        display: "x",
        descriptionKey: "shortcuts.actions.tableRowExport",
      },
      {
        id: "alertDestinationsRowDelete",
        display: "del / ⌫",
        descriptionKey: "shortcuts.actions.tableRowDelete",
      },
    ],
  },

  // ── Alert Sources ───────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.alertSources",
    scope: "alert-sources",
    visible: incidents,
    shortcuts: [
      { id: "alertSourcesAdd", key: "n", descriptionKey: "shortcuts.actions.alertSourcesAdd" },
      {
        id: "alertSourcesRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.alertSourcesRefresh",
      },
      { id: "alertSourcesFocusSearch", key: "/", descriptionKey: "shortcuts.actions.focusSearch" },
    ],
  },

  // ── Alert Templates ─────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.alertTemplates",
    scope: "alert-templates",
    shortcuts: [
      { id: "alertTemplatesAdd", key: "n", descriptionKey: "shortcuts.actions.alertTemplatesAdd" },
      {
        id: "alertTemplatesRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.alertTemplatesRefresh",
      },
      {
        id: "alertTemplatesFocusSearch",
        key: "/",
        descriptionKey: "shortcuts.actions.focusSearch",
      },
      {
        id: "alertTemplatesRowEdit",
        display: "e",
        descriptionKey: "shortcuts.actions.tableRowEdit",
      },
      {
        id: "alertTemplatesRowExport",
        display: "x",
        descriptionKey: "shortcuts.actions.tableRowExport",
      },
      {
        id: "alertTemplatesRowDelete",
        display: "del / ⌫",
        descriptionKey: "shortcuts.actions.tableRowDelete",
      },
    ],
  },

  // ── Streams ─────────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.streams",
    scope: "streams",
    shortcuts: [
      { id: "streamsAdd", key: "n", descriptionKey: "shortcuts.actions.streamsAdd" },
      { id: "streamsRefresh", key: "r", descriptionKey: "shortcuts.actions.streamsRefresh" },
      { id: "streamsFocusSearch", key: "/", descriptionKey: "shortcuts.actions.focusSearch" },
      {
        id: "streamsRowDelete",
        display: "del / ⌫",
        descriptionKey: "shortcuts.actions.tableRowDelete",
      },
    ],
  },

  // ── Pipelines ───────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.pipelines",
    scope: "pipelines",
    shortcuts: [
      { id: "pipelinesAdd", key: "n", descriptionKey: "shortcuts.actions.pipelinesAdd" },
      { id: "pipelinesImport", key: "i", descriptionKey: "shortcuts.actions.pipelinesImport" },
      { id: "pipelinesRefresh", key: "r", descriptionKey: "shortcuts.actions.pipelinesRefresh" },
      { id: "pipelinesFocusSearch", key: "/", descriptionKey: "shortcuts.actions.focusSearch" },
      { id: "pipelinesRowEdit", display: "e", descriptionKey: "shortcuts.actions.tableRowEdit" },
      { id: "pipelinesRowPause", display: "p", descriptionKey: "shortcuts.actions.tableRowPause" },
      {
        id: "pipelinesRowExport",
        display: "x",
        descriptionKey: "shortcuts.actions.tableRowExport",
      },
      {
        id: "pipelinesRowDelete",
        display: "del / ⌫",
        descriptionKey: "shortcuts.actions.tableRowDelete",
      },
    ],
  },

  // ── Kubernetes ──────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.kubernetes",
    scope: "kubernetes",
    shortcuts: [
      {
        id: "k8sPalette",
        // Ctrl+Shift+K opens Firefox's Web Console on Windows and Linux.
        keyForWindows: "ctrl+alt+k",
        keyForMac: "meta+shift+k",
        descriptionKey: "shortcuts.actions.k8sPalette",
        allowInInput: true,
      },
    ],
  },

  // ── Functions ───────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.functions",
    scope: "functions",
    shortcuts: [
      { id: "functionsAdd", key: "n", descriptionKey: "shortcuts.actions.functionsAdd" },
      { id: "functionsImport", key: "i", descriptionKey: "shortcuts.actions.functionsImport" },
      { id: "functionsRefresh", key: "r", descriptionKey: "shortcuts.actions.functionsRefresh" },
      { id: "functionsFocusSearch", key: "/", descriptionKey: "shortcuts.actions.focusSearch" },
      { id: "functionsRowEdit", display: "e", descriptionKey: "shortcuts.actions.tableRowEdit" },
      {
        id: "functionsRowExport",
        display: "x",
        descriptionKey: "shortcuts.actions.tableRowExport",
      },
      {
        id: "functionsRowDelete",
        display: "del / ⌫",
        descriptionKey: "shortcuts.actions.tableRowDelete",
      },
    ],
  },

  // ── Reports ─────────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.reports",
    scope: "reports",
    shortcuts: [
      { id: "reportsAdd", key: "n", descriptionKey: "shortcuts.actions.reportsAdd" },
      { id: "reportsRefresh", key: "r", descriptionKey: "shortcuts.actions.reportsRefresh" },
      { id: "reportsFocusSearch", key: "/", descriptionKey: "shortcuts.actions.focusSearch" },
      { id: "reportsRowEdit", display: "e", descriptionKey: "shortcuts.actions.tableRowEdit" },
      {
        id: "reportsRowDelete",
        display: "del / ⌫",
        descriptionKey: "shortcuts.actions.tableRowDelete",
      },
    ],
  },

  // ── IAM — Users ─────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.iamUsers",
    scope: "iam-users",
    shortcuts: [
      { id: "iamUsersAdd", key: "n", descriptionKey: "shortcuts.actions.iamUsersAdd" },
      { id: "iamUsersRefresh", key: "r", descriptionKey: "shortcuts.actions.iamUsersRefresh" },
      { id: "iamUsersFocusSearch", key: "/", descriptionKey: "shortcuts.actions.focusSearch" },
      { id: "iamUsersRowEdit", display: "e", descriptionKey: "shortcuts.actions.tableRowEdit" },
      {
        id: "iamUsersRowDelete",
        display: "del / ⌫",
        descriptionKey: "shortcuts.actions.tableRowDelete",
      },
    ],
  },

  // ── IAM — Roles ─────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.iamRoles",
    scope: "iam-roles",
    visible: rbac,
    shortcuts: [
      { id: "iamRolesAdd", key: "n", descriptionKey: "shortcuts.actions.iamRolesAdd" },
      { id: "iamRolesRefresh", key: "r", descriptionKey: "shortcuts.actions.iamRolesRefresh" },
      { id: "iamRolesFocusSearch", key: "/", descriptionKey: "shortcuts.actions.focusSearch" },
      { id: "iamRolesRowEdit", display: "e", descriptionKey: "shortcuts.actions.tableRowEdit" },
      {
        id: "iamRolesRowDelete",
        display: "del / ⌫",
        descriptionKey: "shortcuts.actions.tableRowDelete",
      },
    ],
  },

  // ── IAM — Groups ────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.iamGroups",
    scope: "iam-groups",
    visible: rbac,
    shortcuts: [
      { id: "iamGroupsAdd", key: "n", descriptionKey: "shortcuts.actions.iamGroupsAdd" },
      { id: "iamGroupsRefresh", key: "r", descriptionKey: "shortcuts.actions.iamGroupsRefresh" },
      { id: "iamGroupsFocusSearch", key: "/", descriptionKey: "shortcuts.actions.focusSearch" },
      { id: "iamGroupsRowEdit", display: "e", descriptionKey: "shortcuts.actions.tableRowEdit" },
      {
        id: "iamGroupsRowDelete",
        display: "del / ⌫",
        descriptionKey: "shortcuts.actions.tableRowDelete",
      },
    ],
  },

  // ── IAM — Service Accounts ──────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.iamServiceAccounts",
    scope: "iam-service-accounts",
    shortcuts: [
      {
        id: "iamServiceAccountsAdd",
        key: "n",
        descriptionKey: "shortcuts.actions.iamServiceAccountsAdd",
      },
      {
        id: "iamServiceAccountsRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.iamServiceAccountsRefresh",
      },
      {
        id: "iamServiceAccountsFocusSearch",
        key: "/",
        descriptionKey: "shortcuts.actions.focusSearch",
      },
      {
        id: "iamServiceAccountsRowEdit",
        display: "e",
        descriptionKey: "shortcuts.actions.tableRowEdit",
      },
      {
        id: "iamServiceAccountsRowDelete",
        display: "del / ⌫",
        descriptionKey: "shortcuts.actions.tableRowDelete",
      },
    ],
  },

  // ── IAM — Ingestion Tokens ──────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.ingestionTokens",
    scope: "ingestion-tokens",
    shortcuts: [
      {
        id: "ingestionTokensAdd",
        key: "n",
        descriptionKey: "shortcuts.actions.ingestionTokensAdd",
      },
      {
        id: "ingestionTokensRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.ingestionTokensRefresh",
      },
      {
        id: "ingestionTokensFocusSearch",
        key: "/",
        descriptionKey: "shortcuts.actions.focusSearch",
      },
    ],
  },

  // ── IAM — Synthetics Tokens ─────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.syntheticsTokens",
    scope: "synthetics-tokens",
    shortcuts: [
      {
        id: "syntheticsTokensAdd",
        key: "n",
        descriptionKey: "shortcuts.actions.syntheticsTokensAdd",
      },
      {
        id: "syntheticsTokensRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.syntheticsTokensRefresh",
      },
      {
        id: "syntheticsTokensFocusSearch",
        key: "/",
        descriptionKey: "shortcuts.actions.focusSearch",
      },
    ],
  },

  // ── Synthetics — Journey editor ─────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.syntheticsJourney",
    scope: "synthetics-journey",
    shortcuts: [
      {
        id: "syntheticsJourneyFocusSearch",
        key: "/",
        descriptionKey: "shortcuts.actions.focusSearch",
      },
    ],
  },

  // ── Running Queries ─────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.runningQueries",
    scope: "running-queries",
    visible: metaAdmin,
    shortcuts: [
      {
        id: "runningQueriesRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.runningQueriesRefresh",
      },
      {
        id: "runningQueriesFocusSearch",
        key: "/",
        descriptionKey: "shortcuts.actions.focusSearch",
      },
    ],
  },

  // ── Alert Incidents ─────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.alertIncidents",
    scope: "alert-incidents",
    visible: incidents,
    shortcuts: [
      {
        id: "alertIncidentsRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.alertIncidentsRefresh",
      },
    ],
  },

  // ── Downtimes ───────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.downtimes",
    scope: "downtimes",
    visible: downtimes,
    shortcuts: [
      { id: "downtimesCreate", key: "n", descriptionKey: "shortcuts.actions.downtimesCreate" },
      { id: "downtimesRefresh", key: "r", descriptionKey: "shortcuts.actions.downtimesRefresh" },
      { id: "downtimesFocusSearch", key: "/", descriptionKey: "shortcuts.actions.focusSearch" },
    ],
  },

  // ── On-Call: the list screens ───────────────────────────────────────────
  // One scope for Pages / My on-call / Teams / Routing. A page registers only
  // the ids it actually handles, so sharing the scope costs nothing and lets
  // `r` mean "refresh this list" everywhere in the module.
  {
    pageKey: "shortcuts.pages.oncall",
    scope: "oncall",
    shortcuts: [
      { id: "oncallRefresh", key: "r", descriptionKey: "shortcuts.actions.oncallRefresh" },
      { id: "oncallSearch", key: "/", descriptionKey: "shortcuts.actions.focusSearch" },
      { id: "oncallNewTeam", key: "n", descriptionKey: "shortcuts.actions.oncallNewTeam" },
    ],
  },

  // ── On-Call: one page ───────────────────────────────────────────────────
  // Its own scope: `r` on a record would mean something different from `r` on
  // a list, and `shift+r` must not be shadowed by the list's refresh.
  {
    pageKey: "shortcuts.pages.oncallDetail",
    scope: "oncall-detail",
    shortcuts: [
      { id: "oncallAck", key: "a", descriptionKey: "shortcuts.actions.oncallAck" },
      { id: "oncallEscalate", key: "e", descriptionKey: "shortcuts.actions.oncallEscalate" },
      { id: "oncallSnooze", key: "s", descriptionKey: "shortcuts.actions.oncallSnooze" },
      { id: "oncallResolve", key: "shift+r", descriptionKey: "shortcuts.actions.oncallResolve" },
    ],
  },

  // ── Pipeline Destinations ───────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.pipelineDestinations",
    scope: "pipeline-destinations",
    visible: enterprise,
    shortcuts: [
      {
        id: "pipelineDestinationsRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.pipelineDestinationsRefresh",
      },
    ],
  },

  // ── Enrichment Tables ───────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.enrichmentTables",
    scope: "enrichment-tables",
    shortcuts: [
      {
        id: "enrichmentTablesRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.enrichmentTablesRefresh",
      },
    ],
  },

  // ── IAM — Invitations ───────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.iamInvitations",
    scope: "iam-invitations",
    visible: cloud,
    shortcuts: [
      {
        id: "iamInvitationsRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.iamInvitationsRefresh",
      },
    ],
  },

  // ── IAM — Organizations ─────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.iamOrganizations",
    scope: "iam-organizations",
    shortcuts: [
      {
        id: "iamOrganizationsRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.iamOrganizationsRefresh",
      },
    ],
  },

  // ── Regex Patterns ──────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.regexPatterns",
    scope: "regex-patterns",
    visible: enterprise,
    shortcuts: [
      {
        id: "regexPatternsRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.regexPatternsRefresh",
      },
    ],
  },

  // ── Cipher Keys ─────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.cipherKeys",
    scope: "cipher-keys",
    visible: cipherKeys,
    shortcuts: [
      { id: "cipherKeysRefresh", key: "r", descriptionKey: "shortcuts.actions.cipherKeysRefresh" },
    ],
  },

  // ── Nodes ───────────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.nodes",
    scope: "nodes",
    visible: selfHostedMetaAdmin,
    shortcuts: [{ id: "nodesRefresh", key: "r", descriptionKey: "shortcuts.actions.nodesRefresh" }],
  },

  // ── Model Pricing ───────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.modelPricing",
    scope: "model-pricing",
    visible: modelPricing,
    shortcuts: [
      {
        id: "modelPricingRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.modelPricingRefresh",
      },
    ],
  },
  {
    pageKey: "shortcuts.pages.modelPricingGaps",
    scope: "model-pricing-gaps",
    visible: modelPricing,
    shortcuts: [
      {
        id: "modelPricingGapsRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.modelPricingGapsRefresh",
      },
    ],
  },

  // ── Search Schedulers ───────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.searchSchedulers",
    scope: "search-schedulers",
    visible: enterprise,
    shortcuts: [
      {
        id: "searchSchedulersRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.searchSchedulersRefresh",
      },
    ],
  },

  // ── Search History ──────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.searchHistory",
    scope: "search-history",
    shortcuts: [
      {
        id: "searchHistoryRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.searchHistoryRefresh",
      },
    ],
  },

  // ── Sessions ────────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.sessions",
    scope: "sessions",
    shortcuts: [
      { id: "sessionsRefresh", key: "r", descriptionKey: "shortcuts.actions.sessionsRefresh" },
    ],
  },

  // ── Online Evals — Templates ────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.evalTemplates",
    scope: "eval-templates",
    visible: onlineEvals,
    shortcuts: [
      {
        id: "evalTemplatesRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.evalTemplatesRefresh",
      },
    ],
  },

  // ── Online Evals — Quality ──────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.quality",
    scope: "quality",
    visible: onlineEvals,
    shortcuts: [
      { id: "qualityBack", key: "escape", descriptionKey: "shortcuts.actions.qualityBack" },
    ],
  },

  // ── Online Evals — Scorers ──────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.scorers",
    scope: "scorers",
    visible: onlineEvals,
    shortcuts: [
      { id: "scorersRefresh", key: "r", descriptionKey: "shortcuts.actions.scorersRefresh" },
    ],
  },

  // ── Online Evals — Jobs ─────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.evalJobs",
    scope: "eval-jobs",
    visible: onlineEvals,
    shortcuts: [
      { id: "evalJobsRefresh", key: "r", descriptionKey: "shortcuts.actions.evalJobsRefresh" },
    ],
  },

  // ── Online Evals — Score Configs ────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.scoreConfigs",
    scope: "score-configs",
    visible: onlineEvals,
    shortcuts: [
      {
        id: "scoreConfigsRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.scoreConfigsRefresh",
      },
    ],
  },

  // ── AI Observability lists ───────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.aiDatasets",
    scope: "ai-datasets",
    visible: enterpriseOrCloud,
    shortcuts: [
      { id: "aiDatasetsRefresh", key: "r", descriptionKey: "shortcuts.actions.aiDatasetsRefresh" },
    ],
  },
  {
    pageKey: "shortcuts.pages.aiDatasetItems",
    scope: "ai-dataset-items",
    visible: enterpriseOrCloud,
    shortcuts: [
      {
        id: "aiDatasetItemsRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.aiDatasetItemsRefresh",
      },
    ],
  },
  {
    pageKey: "shortcuts.pages.aiQueues",
    scope: "ai-queues",
    visible: enterpriseOrCloud,
    shortcuts: [
      { id: "aiQueuesRefresh", key: "r", descriptionKey: "shortcuts.actions.aiQueuesRefresh" },
    ],
  },
  {
    pageKey: "shortcuts.pages.aiQueueItems",
    scope: "ai-queue-items",
    visible: enterpriseOrCloud,
    shortcuts: [
      {
        id: "aiQueueItemsRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.aiQueueItemsRefresh",
      },
    ],
  },
  {
    pageKey: "shortcuts.pages.aiPrompts",
    scope: "ai-prompts",
    visible: enterpriseOrCloud,
    shortcuts: [
      { id: "aiPromptsRefresh", key: "r", descriptionKey: "shortcuts.actions.aiPromptsRefresh" },
    ],
  },
  {
    pageKey: "shortcuts.pages.aiExperiments",
    scope: "ai-experiments",
    visible: enterpriseOrCloud,
    shortcuts: [
      {
        id: "aiExperimentsRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.aiExperimentsRefresh",
      },
    ],
  },
  {
    pageKey: "shortcuts.pages.aiExperimentResults",
    scope: "ai-experiment-results",
    visible: enterpriseOrCloud,
    shortcuts: [
      {
        id: "aiExperimentResultsRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.aiExperimentResultsRefresh",
      },
    ],
  },
  {
    pageKey: "shortcuts.pages.aiRemoteTasks",
    scope: "ai-remote-tasks",
    visible: enterpriseOrCloud,
    shortcuts: [
      {
        id: "aiRemoteTasksRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.aiRemoteTasksRefresh",
      },
    ],
  },
  {
    pageKey: "shortcuts.pages.aiPage",
    scope: "ai-page",
    visible: enterpriseOrCloud,
    shortcuts: [
      { id: "aiPageRefresh", key: "r", descriptionKey: "shortcuts.actions.aiPageRefresh" },
    ],
  },
  // An open detail drawer's scope sits above its page, so R refreshes the drawer while it is open.
  {
    pageKey: "shortcuts.pages.aiDrawer",
    scope: "ai-drawer",
    visible: enterpriseOrCloud,
    shortcuts: [
      {
        id: "aiDrawerRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.aiDrawerRefresh",
        allowInDialog: true,
      },
    ],
  },

  // ── Actions ─────────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.actions",
    scope: "actions",
    visible: enterpriseOrCloud,
    shortcuts: [
      { id: "actionsRefresh", key: "r", descriptionKey: "shortcuts.actions.actionsRefresh" },
    ],
  },

  // ── LLM Providers ───────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.llmProviders",
    scope: "llm-providers",
    visible: onlineEvals,
    shortcuts: [
      {
        id: "llmProvidersRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.llmProvidersRefresh",
      },
    ],
  },

  // ── AI Toolsets ─────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.aiToolsets",
    scope: "ai-toolsets",
    visible: enterprise,
    shortcuts: [
      { id: "aiToolsetsRefresh", key: "r", descriptionKey: "shortcuts.actions.aiToolsetsRefresh" },
    ],
  },

  // ── AI Memory ───────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.aiMemory",
    scope: "ai-memory",
    visible: enterprise,
    shortcuts: [
      { id: "aiMemoryRefresh", key: "r", descriptionKey: "shortcuts.actions.aiMemoryRefresh" },
    ],
  },

  // ── Organization Management ─────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.orgManagement",
    scope: "organization-management",
    visible: cloudMetaAdmin,
    shortcuts: [
      {
        id: "orgManagementRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.orgManagementRefresh",
      },
    ],
  },

  // ── User Management ─────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.userManagement",
    scope: "user-management",
    visible: cloudMetaAdmin,
    shortcuts: [
      {
        id: "userManagementRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.userManagementRefresh",
      },
    ],
  },

  // ── RUM — Errors ────────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.rumErrors",
    scope: "rum-errors",
    shortcuts: [
      { id: "rumErrorsRefresh", key: "r", descriptionKey: "shortcuts.actions.rumErrorsRefresh" },
      {
        id: "rumErrorsCopyUrl",
        keyForWindows: "ctrl+shift+c",
        keyForMac: "meta+shift+c",
        descriptionKey: "shortcuts.actions.rumErrorsCopyUrl",
      },
    ],
  },

  // ── RUM — Sessions ──────────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.rumSessions",
    scope: "rum-sessions",
    shortcuts: [
      {
        id: "rumSessionsRefresh",
        key: "r",
        descriptionKey: "shortcuts.actions.rumSessionsRefresh",
      },
      {
        id: "rumSessionsCopyUrl",
        keyForWindows: "ctrl+shift+c",
        keyForMac: "meta+shift+c",
        descriptionKey: "shortcuts.actions.rumSessionsCopyUrl",
      },
    ],
  },

  // ── RUM — Source Maps ───────────────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.sourceMaps",
    scope: "rum-source-maps",
    shortcuts: [
      { id: "sourceMapsRefresh", key: "r", descriptionKey: "shortcuts.actions.sourceMapsRefresh" },
    ],
  },

  // ── Fleet — Overview flow map ───────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.fleetOverview",
    scope: "fleet-overview",
    shortcuts: [
      {
        id: "fleetFlowCloseDetails",
        key: "escape",
        descriptionKey: "shortcuts.actions.fleetFlowCloseDetails",
      },
    ],
  },

  // ── Fleet — Configuration editor ────────────────────────────────────────
  {
    pageKey: "shortcuts.pages.fleetConfigEditor",
    scope: "fleet-config-editor",
    shortcuts: [
      {
        id: "fleetEditorDeleteNode",
        keys: ["delete", "backspace"],
        display: "del / ⌫",
        descriptionKey: "shortcuts.actions.fleetEditorDeleteNode",
      },
    ],
  },
];

// ---------------------------------------------------------------------------
// Flat id → definition lookup (registerable shortcuts only)
// ---------------------------------------------------------------------------

/** A registerable shortcut definition resolved from the registry by id. */
export interface ShortcutDef {
  id: string;
  scope?: string;
  descriptionKey: string;
  key?: string;
  keyForWindows?: string;
  keyForMac?: string;
  keys?: string[];
  allowInInput?: boolean;
  skipInInput?: boolean;
  allowInDialog?: boolean;
}

function isRegisterable(e: ShortcutEntry): boolean {
  return !!(e.key || e.keyForWindows || e.keyForMac || e.keys);
}

const DEFS: Map<string, ShortcutDef> = (() => {
  const map = new Map<string, ShortcutDef>();
  for (const group of SHORTCUT_REGISTRY) {
    for (const e of group.shortcuts) {
      if (map.has(e.id)) {
        console.warn(`[shortcutRegistry] Duplicate shortcut id "${e.id}".`);
      }
      if (!isRegisterable(e)) continue;
      map.set(e.id, {
        id: e.id,
        scope: group.scope,
        descriptionKey: e.descriptionKey,
        key: e.key,
        keyForWindows: e.keyForWindows,
        keyForMac: e.keyForMac,
        keys: e.keys,
        allowInInput: e.allowInInput,
        skipInInput: e.skipInInput,
        allowInDialog: e.allowInDialog,
      });
    }
  }
  return map;
})();

/**
 * Look up a registerable shortcut definition by id. Returns undefined for
 * unknown or display-only ids. Used by `useShortcuts([{ id, handler }])` and by
 * unit / e2e tests.
 */
export function getShortcutDef(id: string): ShortcutDef | undefined {
  return DEFS.get(id);
}

// Every entry (registerable AND display-only), keyed by id — for display lookups.
const ENTRIES: Map<string, ShortcutEntry> = (() => {
  const map = new Map<string, ShortcutEntry>();
  for (const group of SHORTCUT_REGISTRY) {
    for (const e of group.shortcuts) map.set(e.id, e);
  }
  return map;
})();

/** Lists the assistant's dictation chord in the cheatsheet; a ref, so an open cheatsheet follows it. */
export function setDictationReady(ready: boolean): void {
  dictationReady.value = ready;
}

/**
 * Resolve a shortcut's display key(s) by id — for tooltips / `OShortcut`. Works
 * for any id, including display-only ones. Returns the Windows/common combo
 * (OShortcut renders `ctrl`→`⌘` on Mac), the bare key, the list of bindings, or
 * the leading token of a multi-binding label (e.g. "del / ⌫" → "del").
 */
export function getShortcutDisplay(
  id: string,
  mac: boolean = isMacOS(),
): string | string[] | undefined {
  const e = ENTRIES.get(id);
  if (!e) return undefined;
  if (e.keyForWindows) return platformDisplay(e, mac);
  if (e.key) return e.key;
  if (e.keys?.length) return e.keys;
  if (e.display) return e.display.split(" / ")[0].trim();
  return undefined;
}

/**
 * The combo to show for a platform pair. Renderers turn `ctrl` into ⌘ on Mac, so a
 * Mac binding that is not that plain swap is shown as bound, with `control` for ⌃.
 */
export function platformDisplay(e: ShortcutEntry, mac: boolean): string {
  const win = e.keyForWindows ?? "";
  if (!mac || !e.keyForMac || chordOf(e.keyForMac) === chordOf(win.replace(/\bctrl\b/g, "meta")))
    return win;
  const tokens = e.keyForMac.split("+");
  return tokens.map((k) => (k === "ctrl" ? "control" : k === "meta" ? "ctrl" : k)).join("+");
}

function chordOf(combo: string): string {
  return combo.split("+").sort().join("+");
}

/**
 * Resolve a definition's registration key(s) for the given platform.
 *  - `keys`            → all of them (multiple equivalent bindings)
 *  - platform pair     → the combo for this platform (mac ⇒ keyForMac)
 *  - `key`             → as-is
 */
export function resolveShortcutKeys(def: ShortcutDef, mac: boolean): string[] {
  if (def.keys?.length) return def.keys;
  const platform = (mac ? def.keyForMac : def.keyForWindows) ?? def.key;
  return platform ? [platform] : [];
}
