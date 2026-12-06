<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<script setup lang="ts">
import { saveMonitorMutation } from "@/services/synthetics.queries";
import { syntheticsKeys } from "@/services/synthetics.querykeys";
import { useOrgId } from "@/composables/query/useOrgId";
import { useMutation } from "@tanstack/vue-query";
import { destinationsQuery } from "@/services/alert_destination.queries";
import { queryClient } from "@/composables/query/queryClient";
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from "vue";
import { cloneDeep } from "lodash-es";
import { useRouter, useRoute, onBeforeRouteLeave, onBeforeRouteUpdate } from "vue-router";
import { useActiveFolderContext } from "@/composables/contextProviders/activeFolder";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { useStore } from "vuex";
import type {
  BrowserCheck,
  BrowserStep,
  SyntheticsLocation,
  SyntheticsDevice,
  SyntheticsFolder,
  SyntheticsEnvironment,
  AgentSetup,
  BlockedReason,
  ReplayResponse,
  BrowserScript,
  SyntheticsScriptsInfo,
} from "@/types/synthetics";
import config from "@/aws-exports";
import {
  emptyScript,
  isScriptCheck,
  nextSignatureBaseline,
  recordedBrowserLocations,
  RUNTIME_PLAYWRIGHT_TEST,
  scriptEligibleLocations,
  signatureIsStale,
  validateScriptForSave,
  withoutStaleSignature,
  type SignatureBaseline,
} from "@/utils/synthetics/playwrightScript";
import ScriptModeChoice, {
  type CheckMode,
} from "@/components/synthetics/script/ScriptModeChoice.vue";
import ScriptEditorStep from "@/components/synthetics/script/ScriptEditorStep.vue";
import ScriptVariablesPanel from "@/components/synthetics/script/ScriptVariablesPanel.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import useSyntheticsRecorder from "@/composables/useSyntheticsRecorder";
import { journeyToWireSteps } from "@/utils/synthetics/mapRecordedStep";
import { fetchChildJourney } from "@/utils/synthetics/fetchChildJourney";
import type { WireStep } from "@/types/synthetics";
import {
  buildResolvedGrouped,
  knownVariableNames,
} from "@/components/synthetics/variables/resolved";
import { buildVariableSuggestions } from "@/components/synthetics/variables/suggestions";
import {
  classifyReplayNames,
  defaultReplayEnvironmentId,
  GLOBAL_ONLY,
  replayEnvironmentOptions,
  replayInputs,
  sharedPlainValues,
  type ReplayNameStatus,
} from "@/components/synthetics/variables/replayInputs";
import { serverMessage } from "@/components/synthetics/variables/serverMessage";
import { useSharedVariables } from "@/components/synthetics/variables/useSharedVariables";
import {
  expandJourney,
  loadChildren,
  opensStartingUrl,
  placeholdersIn,
  translateStepId,
  type ChildJourney,
  type ExpansionMap,
} from "@/utils/synthetics/expandJourney";
import {
  browserMaxSteps,
  computeRunBudget,
  computeScriptRunBudget,
  formatBudgetDuration,
  JOB_LEASE_MS,
} from "@/utils/synthetics/runBudget";
import { classifyPreflightFailure } from "@/utils/synthetics/replayFailure";
import {
  buildCreateBrowserTestPayload,
  mapResponseToBrowserCheck,
} from "@/utils/synthetics/buildPayload";
import { browserCheckChanged } from "@/utils/synthetics/payloadChanged";
import {
  extractEligibility,
  type ExtractEligibility,
  type ReferencedByState,
} from "@/utils/synthetics/extractEligibility";
import {
  buildExtractedChildCheck,
  splitVariablesForChild,
} from "@/utils/synthetics/buildExtractedChild";
import {
  makeBrowserCheckGateSchema,
  makeBrowserCheckSaveSchema,
} from "@/components/synthetics/CreateBrowserTest.schema";
import { CHROME_UI_LABELS, SETUP_QUERY_PARAM } from "@/constants/synthetics";
import { getFoldersListByType } from "@/utils/commons";
import { selectSyntheticsFolder, withCheckFolder } from "@/utils/synthetics/selectFolder";
import { syntheticsEditRoute, syntheticsListRoute } from "@/utils/synthetics/routes";
import syntheticsService from "@/services/synthetics";
import { loggableError, type SecretBind } from "@/services/secrets";
import { toast } from "@/lib/feedback/Toast/useToast";
import { templateBindingError } from "@/utils/alerts/templateBindingError";
import SecretSaveRefusal from "@/views/Secrets/SecretSaveRefusal.vue";
import SecretBindBox from "@/views/Secrets/SecretBindBox.vue";
import {
  refusalFrom,
  useSecretConsumer,
  useSecretPickerShown,
  type SecretRefusal,
} from "@/views/Secrets/useSecretConsumer";
import {
  checkRefTexts,
  secureNames,
  stepUrlRefusal,
  urlRefRefusal,
  type UrlRefusal,
} from "@/utils/synthetics/writeOnly";
import { useEditorDraft } from "@/composables/useEditorDraft";
import {
  deleteEditorDraft,
  deleteEditorDraftsFor,
  readEditorDraft,
  stableStringify,
  type EditorDraftScope,
} from "@/utils/drafts/editorDraftStore";
import {
  describeCheckRedacted,
  redactCheckDraftSecrets,
  reentryValidationKey,
  refillTypedStepWires,
} from "@/utils/synthetics/checkDraftSecrets";
import EditorDraftDialogs from "@/components/common/drafts/EditorDraftDialogs.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OTemplateInput from "@/lib/forms/TemplateInput/OTemplateInput.vue";
import VariableSuggestionRow from "@/components/synthetics/variables/VariableSuggestionRow.vue";
import ExtensionSetupChecklist from "@/components/synthetics/ExtensionSetupChecklist.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OStepper from "@/lib/navigation/Stepper/OStepper.vue";
import OStep from "@/lib/navigation/Stepper/OStep.vue";
import OSplitter from "@/lib/core/Splitter/OSplitter.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import BrowserJourney from "@/components/synthetics/journey/BrowserJourney.vue";
import ExtractSubtestDialog from "@/components/synthetics/journey/ExtractSubtestDialog.vue";
import MissingValueDialog from "@/components/synthetics/journey/MissingValueDialog.vue";
import JourneyStartPill from "@/components/synthetics/journey/JourneyStartPill.vue";
import JourneyStepCount from "@/components/synthetics/journey/JourneyStepCount.vue";
import ReplayEnvironmentMenu from "@/components/synthetics/journey/ReplayEnvironmentMenu.vue";
import ReplaySecretsDialog from "@/components/synthetics/journey/ReplaySecretsDialog.vue";
import JourneyUsedByPopover from "@/components/synthetics/journey/JourneyUsedByPopover.vue";
import { useReplaySecrets } from "@/components/synthetics/journey/useReplaySecrets";
import type { ExtractForm } from "@/components/synthetics/journey/ExtractSubtestDialog.schema";
import CheckConfigure from "@/components/synthetics/configure/CheckConfigure.vue";
import CheckVariablesPanel from "@/components/synthetics/configure/CheckVariablesPanel.vue";
import useCheckWizardUi, {
  VARIABLES_SPLITTER_LIMITS,
} from "@/composables/synthetics/useCheckWizardUi";
import AgentSetupDrawer from "@/components/synthetic-monitoring/AgentSetupDrawer.vue";
import CreateBrowserTestSkeleton from "@/components/synthetics/CreateBrowserTestSkeleton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import EmptyBrowserCheck from "@/lib/core/EmptyState/illustrations/EmptyBrowserCheck.vue";
import useBreakpoint from "@/composables/useBreakpoint";

const router = useRouter();
const route = useRoute();
const store = useStore();
const orgIdForWrites = useOrgId();
const saveMonitor = useMutation(() => saveMonitorMutation(orgIdForWrites.value));

// Private locations are served by agents deployed inside the customer's network,
// the one enterprise part of synthetics. Gated on its own /config flag so an OSS
// build still offers public, Lambda-served locations.
const privateLocationsEnabled = computed(() =>
  Boolean(store.state.zoConfig?.synthetics_private_locations_enabled),
);
const { t } = useI18nTyped();
// Shared with CheckConfigure so a drag on either page carries to the other.
const { variablesSplitter } = useCheckWizardUi();

// One flag for both steps: the header toggle is on both, so the panel follows the author across them.
const variablesPanelOpen = ref(false);
const variablesToggleRef = ref<InstanceType<typeof OButton> | null>(null);
const variablesToggleLabel = computed(() =>
  variablesPanelOpen.value
    ? t("synthetics.variablesPanel.collapsePanel")
    : t("synthetics.variablesPanel.openPanel"),
);
const journeySplitter = computed({
  get: () => (variablesPanelOpen.value ? variablesSplitter.value : 100),
  set: (v: number) => (variablesSplitter.value = v),
});
const journeySplitterLimits = computed<[number, number]>(() =>
  variablesPanelOpen.value ? VARIABLES_SPLITTER_LIMITS : [100, 100],
);

function closeVariablesPanel() {
  variablesPanelOpen.value = false;
  nextTick(() => (variablesToggleRef.value?.$el as HTMLElement | undefined)?.focus());
}

const variablesHintParams = computed(() => ({
  variables: "{{variables}}",
  baseUrl: "{{BASE_URL}}",
}));

// Three top-level phases:
//   gate            → URL + name inputs
//   extension-setup → install extension checklist (only when extension not yet installed)
//   editor          → tabbed check editor
const phase = ref<"gate" | "extension-setup" | "editor">("gate");
const headerTitle = computed(() => {
  if (phase.value === "gate") return t("synthetics.createBrowserTest.newBrowserCheck");
  if (phase.value === "extension-setup") return t("synthetics.createBrowserTest.setupRecorder");
  if (isLoadingEdit.value) return t("synthetics.createBrowserTest.loading");
  if (loadError.value) return t("synthetics.createBrowserTest.loadFailedTitle");
  return check.value.name || t("synthetics.createBrowserTest.untitledCheck");
});
const folderName = computed(() => {
  const fid = check.value.folder;
  if (!fid || fid === "default") return "";
  return folders.value.find((f) => f.folderId === fid)?.name ?? "";
});
const { isMobile, isDesktop } = useBreakpoint();
/** A phone has no room for the header's Used by button, so the count joins the subtitle. */
const headerSubtitle = computed(() => {
  const count = referencedByCount.value;
  if (!isMobile.value || count === 0) return raw(folderName.value);
  if (!folderName.value) return t("synthetics.journey.usedBy.subtitleNoFolder", { count }, count);
  return t("synthetics.journey.usedBy.subtitle", { folder: folderName.value, count }, count);
});
/**
 * Where every exit from this wizard lands.
 *
 * Tracks `check.folder` rather than `?folder=` so that changing the folder in
 * the Configure step and then backing out returns to the folder the check now
 * lives in. `org_identifier` comes from the store, matching the app-wide
 * convention — reading it back off the URL is what let it go missing.
 */
const backTo = computed(() =>
  syntheticsListRoute({ orgIdentifier: orgIdentifier.value, folderId: check.value.folder }),
);
const currentStep = ref(1);
const journeyStepDone = ref(false);
const checkName = ref("");
const startUrl = ref("");
const props = defineProps<{ editId?: string | null }>();
const isLoadingEdit = ref(false);
const loadError = ref(false);
/** Header controls for the check's start show only once there is a loaded check to edit. */
const showStartControls = computed(
  () => phase.value === "editor" && !isLoadingEdit.value && !loadError.value,
);
/** Reported by BrowserJourney; it only exists on the Journey step, so elsewhere nothing is running. */
const journeyLocked = ref(false);
const startControlsLocked = computed(() => currentStep.value === 1 && journeyLocked.value);
const urlError = ref("");
const validationErrors = ref<Record<string, string>>({});

/**
 * What one scheduled fire of this check would cost in the worst case, against
 * the lease the server holds for it. Recomputed live so the Configure step can
 * show the number before the author hits Save.
 */
// The server's configured ceiling, so the form blocks only what the server would refuse.
const leaseLimitMs = computed(() => {
  const secs = scriptsInfo.value?.job_lease_max_secs;
  return typeof secs === "number" && secs > 0 ? secs * 1000 : JOB_LEASE_MS;
});
const runBudget = computed(() =>
  isScriptCheck(check.value)
    ? computeScriptRunBudget({
        combos: check.value.browserDevices?.length ?? 1,
        retries: check.value.retries ?? 0,
        waitBeforeRetrySecs: check.value.waitBeforeRetrySecs ?? 0,
        journeyBudgetMs: check.value.browserConfigExtras?.journey_budget_ms,
        leaseLimitMs: leaseLimitMs.value,
      })
    : computeRunBudget({
        combos: check.value.browserDevices?.length ?? 1,
        retries: check.value.retries ?? 0,
        waitBeforeRetrySecs: check.value.waitBeforeRetrySecs ?? 0,
        leaseLimitMs: leaseLimitMs.value,
      }),
);

const gateSchema = computed(() => makeBrowserCheckGateSchema(t));
const saveSchema = computed(() => makeBrowserCheckSaveSchema(t));

// Extension setup state — persists across phases in this session.
// `extensionInstalled` is now driven by a real runtime probe (not a manual click).
const recorder = useSyntheticsRecorder(t);
const extensionInstalled = ref(false);
// Session-only on purpose: persisting the attestations would keep tasks
// pre-completed after the extension is removed. After the connect step's
// page refresh, the install task re-completes itself through live detection.
const installAck = ref(false);
const incognitoAllowed = ref(false);

const setupInstallDone = computed(() => extensionReady.value || installAck.value);
const setupAllDone = computed(() => extensionReady.value && incognitoAllowed.value);
const setupCtaLabel = computed(() =>
  setupAllDone.value
    ? t("synthetics.createBrowserTest.setupOpenRecord")
    : t("synthetics.createBrowserTest.setupCtaLocked", {
        action: t("synthetics.createBrowserTest.setupOpenRecord"),
      }),
);
const setupBlockingHint = computed(() => {
  if (!setupInstallDone.value) return t("synthetics.createBrowserTest.setupHintInstall");
  if (!incognitoAllowed.value)
    return t("synthetics.createBrowserTest.setupHintIncognito", {
      setting: CHROME_UI_LABELS.allowIncognito,
    });
  if (!setupAllDone.value)
    return t("synthetics.createBrowserTest.setupHintConnect", {
      action: t("synthetics.createBrowserTest.setupOpenRecord"),
    });
  return null;
});
const extensionReady = ref(false);
const checkingExtension = ref(false);

/**
 * Whether the installed extension can restore the journey before recording.
 *
 * Computed here because this component owns the recorder instance that probed, and
 * read as a capability rather than a version so an older extension degrades to plain
 * recording instead of getting a command it would refuse.
 */
const canRecordFrom = computed(() => extensionReady.value && recorder.hasCapability("recordFrom"));

/**
 * Whether it can also record on the session a FAILED restore left open.
 *
 * A separate capability from `recordFrom`, and read separately, because the two
 * shipped in different extension builds — an installed base that updates on the Web
 * Store's schedule always contains both.
 */
const canRecordFromFailure = computed(
  () => extensionReady.value && recorder.hasCapability("recordFromFailure"),
);

async function probeExtension() {
  checkingExtension.value = true;
  try {
    extensionInstalled.value = await recorder.detectExtension();
  } finally {
    checkingExtension.value = false;
  }
  return extensionInstalled.value;
}

/**
 * Toggling "Allow in Incognito" RELOADS the extension, orphaning this tab's
 * bridge — the old content script's chrome.* APIs die and it answers nothing
 * (see the takeover handshake in the extension's content script). So a
 * connection proven before the toggle proves nothing after it: invalidate and
 * re-probe, keeping the checklist's connect task open until a fresh probe
 * passes. Only the connection is in doubt — the install fact is latched first
 * so task 1 does not regress. Recovery paths if the probe finds the bridge
 * dead: the toolbar-icon click or page refresh the connect task suggests.
 */
function reverifyExtension() {
  if (extensionReady.value) installAck.value = true;
  extensionReady.value = false;
  probeExtension()
    .then((ok) => {
      if (ok) extensionReady.value = true;
    })
    .catch(() => {
      /* bridge orphaned — the connect task guides recovery */
    });
}

watch(incognitoAllowed, (val, old) => {
  if (val && !old) reverifyExtension();
});

// Server-driven lists fetched once here and threaded down to CheckConfigure.
/** Every enabled location; each mode filters it for what it can run. */
const allLocations = ref<SyntheticsLocation[]>([]);
const locations = computed(() => recordedBrowserLocations(allLocations.value));
const locationsLoading = ref(false);
/** The `scripts` block of GET /locations: server flag, Q1 permission, probe release. */
const scriptsInfo = ref<SyntheticsScriptsInfo | null>(null);
const browsers = ref<string[]>([]);
const devices = ref<SyntheticsDevice[]>([]);
const destinations = ref<string[]>([]);
const folders = ref<SyntheticsFolder[]>([]);
const foldersLoading = ref(false);
const foldersLoaded = ref(false);

const orgIdentifier = computed<string>(
  () => (store.state as any).selectedOrganization?.identifier ?? "",
);

/** Resolves once orgIdentifier is populated — on a hard reload or browser
 *  back-navigation onto this route the store is not hydrated synchronously yet.
 *  Mirrors waitForOrgIdentifier in SyntheticMonitoring.vue. */
function waitForOrgIdentifier(): Promise<void> {
  if (orgIdentifier.value) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const stop = watch(orgIdentifier, (val) => {
      if (val) {
        stop();
        resolve();
      }
    });
  });
}

async function fetchFolders() {
  foldersLoading.value = true;
  try {
    // Without this wait a reload of /synthetics/add?folder=… fires the request
    // against an empty org, and the single catch below would pin the list to []
    // for the rest of the session — leaving the folder select unable to resolve
    // the preselected id and rendering it raw.
    await waitForOrgIdentifier();
    const res = await getFoldersListByType(store, "synthetics");
    folders.value = (res ?? []) as SyntheticsFolder[];
    foldersLoaded.value = true;
  } catch (err) {
    console.error("[synthetics] failed to load folders", err);
    folders.value = [];
  } finally {
    foldersLoading.value = false;
  }
}

// ── Private agent setup (drawer opened from the locations card) ──────────
const showAgentSetup = ref(false);
const agentSetup = ref<AgentSetup | null>(null);
const agentSetupLocationId = ref<string | null>(null);
const agentSetupLocationName = ref<string | null>(null);

async function openAgentSetup(locationId?: string) {
  agentSetupLocationId.value = locationId ?? null;
  agentSetupLocationName.value = locationId
    ? (allLocations.value.find((l) => l.id === locationId)?.label ?? null)
    : null;
  showAgentSetup.value = true;
  if (agentSetup.value) return;
  try {
    const res = await syntheticsService.getAgentSetup(orgIdForWrites.value);
    agentSetup.value = (res.data ?? null) as AgentSetup | null;
  } catch {
    agentSetup.value = null;
  }
}

async function fetchLocations() {
  locationsLoading.value = true;
  try {
    const res = await syntheticsService.getLocations(orgIdForWrites.value);
    const data = res.data ?? {};
    allLocations.value = ((data.locations ?? []) as SyntheticsLocation[]).filter(
      (l) => l.enabled !== false,
    );
    scriptsInfo.value = (data.scripts ?? null) as SyntheticsScriptsInfo | null;
    browsers.value = (data.browsers ?? []) as string[];
    devices.value = (data.devices ?? []) as SyntheticsDevice[];
  } catch (err: any) {
    // A 403 means the endpoint isn't available on this build; fall back to
    // empty silently for those, and only surface real failures.
    allLocations.value = [];
    browsers.value = [];
    devices.value = [];
    scriptsInfo.value = null;
    if (err?.response?.status !== 403) {
      toast({ variant: "error", message: t("synthetics.locations.fetchFailed") });
    }
  } finally {
    locationsLoading.value = false;
  }
}

async function loadDestinations(force = false) {
  try {
    const options = destinationsQuery(
      store.state.selectedOrganization.identifier,
      undefined,
      false,
      ["jira"],
    );
    // A destination created in another tab never expires this tab's cache, so refresh forces.
    if (force) {
      await queryClient.invalidateQueries({
        queryKey: options.queryKey,
        exact: true,
        refetchType: "none",
      });
    }
    const list = await queryClient.fetchQuery(options);
    destinations.value = list.map((d: any) => d.name as string);
  } catch {
    destinations.value = [];
  }
}

async function loadForEdit(id: string) {
  isLoadingEdit.value = true;
  loadError.value = false;
  phase.value = "editor";
  try {
    const org = store.state.selectedOrganization.identifier;
    if (!org) {
      throw new Error("Organization not available");
    }
    const res = await syntheticsService.get(org, id, String(route.query.folder ?? ""));
    const mapped = mapResponseToBrowserCheck(res.data as Record<string, unknown>);
    check.value = mapped;
    savedCheck.value = cloneDeep(mapped);
    serverCheck = cloneDeep(mapped);
    // Not on `BrowserCheck`: `buildCreateBrowserTestPayload` spreads it, and the form never sends it.
    journeyBudgetMs.value = (res.data as any).config?.journey_budget_ms;
    checkName.value = mapped.name;
    startUrl.value = mapped.url;
    journeyStepDone.value = true;
    void loadReferencedBy(id);
    return true;
  } catch (err) {
    console.error("[synthetics] failed to load check for edit", err);
    if ((err as any)?.response?.status === 404) {
      isLoadingEdit.value = false;
      leaveMissingCheck();
      return false;
    }
    loadError.value = true;
    toast({
      variant: "error",
      message: t("synthetics.createBrowserTest.loadFailed"),
    });
    return false;
  } finally {
    isLoadingEdit.value = false;
  }
}

/** A save that stays on the page moves the draft base to the saved check, so the next restore sees no server change. */
async function refreshServerCheck(id: string) {
  try {
    const org = store.state.selectedOrganization.identifier;
    const folder = check.value.folder || String(route.query.folder ?? "");
    const res = await syntheticsService.get(org, id, folder);
    serverCheck = cloneDeep(mapResponseToBrowserCheck(res.data as Record<string, unknown>));
  } catch (err) {
    // The old base stays: a failed read must not look like a deleted check.
    console.error("[synthetics] failed to re-read the saved check", err);
  }
}

/** Opens the drafts once the check is in the form. */
async function loadForEditAndStartDraft(id: string) {
  if (await loadForEdit(id)) await browserDraft.start();
}

function onLoadRetry(actionId?: string) {
  if (!actionId) return;
  if (actionId === "retry" && props.editId) {
    void loadForEditAndStartDraft(props.editId);
  }
}

onMounted(() => {
  // Warm detection so an already-installed extension lets Record skip setup.
  const warmProbe = probeExtension()
    .then((installed) => {
      if (installed) {
        extensionInstalled.value = true;
        extensionReady.value = true;
      }
      return installed;
    })
    .catch(() => false /* extension messaging unavailable — handled in setup screen */);

  // Auto-detect when the content script is injected on demand (toolbar icon click
  // after mid-session install). The content script sends 'oo-bridge-ready' when
  // chrome.scripting.executeScript injects it, and the composable calls this back.
  recorder.registerAutoDetect(() => {
    extensionInstalled.value = true;
    extensionReady.value = true;
  });

  fetchFolders();
  fetchLocations();
  loadDestinations();

  if (props.editId) {
    loadForEditAndStartDraft(props.editId).catch(console.error);
  } else {
    // Preselect the folder the user came from (New Monitor within a folder).
    const folderQuery = route.query.folder;
    if (typeof folderQuery === "string" && folderQuery) {
      check.value = { ...check.value, folder: folderQuery };
    }

    // Restore the gate fields written to the query on entering the setup
    // phase, so its "refresh this page" step doesn't restart the wizard.
    // The attestation checkboxes deliberately reset — install re-verifies
    // through live detection, incognito is re-confirmed with one click.
    const urlQuery = route.query.url;
    const nameQuery = route.query.name;
    if (typeof urlQuery === "string" && urlQuery) startUrl.value = urlQuery;
    if (typeof nameQuery === "string" && nameQuery) checkName.value = nameQuery;
    if (route.query[SETUP_QUERY_PARAM] === "1" && isGateUrlValid.value) {
      commitGate();
      phase.value = "extension-setup";
    } else if (
      typeof urlQuery === "string" &&
      urlQuery &&
      typeof nameQuery === "string" &&
      nameQuery &&
      isGateUrlValid.value
    ) {
      // Both gate fields arrived via the query (the setup flow's refresh, or a
      // prefilled deep link): once the warm probe confirms the extension, the
      // gate has nothing left to ask — skip it. The phase guard keeps a slow
      // probe from yanking the author out of a gate they started editing past.
      warmProbe.then((installed) => {
        if (installed && phase.value === "gate") {
          commitGate();
          phase.value = "editor";
        }
      });
    }
    dropDraftCarriedByQuery();
    void browserDraft.start();
  }
});

// When true, BrowserJourney starts recording immediately on mount
const autoRecord = ref(false);

/** The check as last loaded or saved, which is what server-side moves act on. */
const savedCheck = ref<BrowserCheck | null>(null);
const pickerFolders = computed(() =>
  withCheckFolder(
    folders.value,
    props.editId ? savedCheck.value?.folder : undefined,
    t("dashboard.currentFolderLabel"),
  ),
);
/** The check as the server returned it, kept unmodified so its draft hash is stable. */
let serverCheck: BrowserCheck | null = null;

const check = ref<BrowserCheck>({
  name: "",
  url: "",
  enabled: true,
  folder: "",
  tags: [],
  journey: [],
  schedule: { type: "interval", intervalValue: 5, intervalUnit: "minutes" },
  locations: [],
  // New browser monitors retry once before declaring failure (spec P1.3).
  // A single slow render should never page an on-call engineer; passing on retry
  // is reported as `warning` (flaky), which never alerts. Deliberately changed
  // ONLY here — the buildPayload fallbacks are absent-field defaults, and
  // raising those would silently re-interpret existing monitors stored without
  // a retries value (P1.3.3).
  retries: 1,
  waitBeforeRetrySecs: 5,
  alertIfFails: 1,
  cooldownMins: 5,
  notifications: { destinations: [] },
  rum: { collect: true, sessionReplay: false },
  capture: { screenshot: "on-fail" as const, trace: "on-fail" as const },
  variables: [],
});
useActiveFolderContext("synthetics", () => check.value.folder);

// ── Playwright script mode ──────────────────────────────────────────────────
/** The Cloud build has no script mode at all: the server refuses it there. */
const isCloudBuild = config.isCloud === "true";
const scriptsEnabled = computed(
  () =>
    !isCloudBuild &&
    Boolean(store.state.zoConfig?.synthetics_scripts_enabled) &&
    scriptsInfo.value?.enabled !== false,
);
const canAuthorScripts = computed(() => !!scriptsInfo.value?.can_author);
/** The check's own script is the source of truth, so a draft or a load restores the mode. */
const isScriptMode = computed(() => isScriptCheck(check.value));
const checkMode = computed<CheckMode>({
  get: () => (isScriptMode.value ? "script" : "record"),
  set: (mode: CheckMode) => setCheckMode(mode),
});
/** A saved script check opens read-only for a user without the Q1 permission. */
const scriptReadOnly = computed(
  () => isScriptMode.value && (!canAuthorScripts.value || !scriptsEnabled.value),
);
const scriptRelease = computed(() => scriptsInfo.value?.runner_version ?? "");
const scriptLocations = computed(() => scriptEligibleLocations(allLocations.value));
const chosenScriptLocations = computed(() =>
  scriptLocations.value.filter((l) => check.value.locations.includes(l.id)),
);
const scriptErrors = ref<{ filename?: string; source?: string; grep?: string }>({});
const signatureBaseline = ref<SignatureBaseline | null>(null);
watch(
  () => check.value.script?.signature ?? null,
  () => {
    signatureBaseline.value = nextSignatureBaseline(signatureBaseline.value, check.value);
  },
  { immediate: true },
);
const signatureStale = computed(() => signatureIsStale(signatureBaseline.value, check.value));

function setCheckMode(mode: CheckMode) {
  if (props.editId) return;
  const { script: _script, ...rest } = check.value;
  const extras = { ...(check.value.browserConfigExtras ?? {}) };
  if (mode === "script") {
    check.value = {
      ...rest,
      journey: [],
      script: check.value.script ?? emptyScript(),
      browserConfigExtras: { ...extras, runtime: RUNTIME_PLAYWRIGHT_TEST },
      // A trace can hold session cookies; a script check stores none unless asked.
      capture: { ...(check.value.capture ?? { screenshot: "on-fail" }), trace: "off" },
      // Public locations cannot run a script.
      locations: check.value.locations.filter((id) =>
        scriptLocations.value.some((l) => l.id === id),
      ),
    };
  } else {
    delete extras.runtime;
    check.value = { ...rest, browserConfigExtras: extras };
  }
}

function onScriptUpdate(script: BrowserScript) {
  onConfigureUpdate({ ...check.value, script });
  scriptErrors.value = {};
}

function onScriptEnvUpdate(env: string[]) {
  if (!check.value.script) return;
  onScriptUpdate({ ...check.value.script, env });
}

/** Every variable and secret name a script can pick, with its secret flag. */
const scriptEnvOptions = computed(() => {
  const out = new Map<string, boolean>();
  for (const s of variableSuggestions.value ?? []) out.set(s.name.trim(), s.secret);
  for (const v of check.value.variables ?? []) out.set(v.name.trim(), !!v.secure);
  for (const v of check.value.secrets ?? []) out.set(v.name.trim(), true);
  return [...out.entries()].map(([name, secret]) => ({ name, secret }));
});

/** "Add variable" swaps the script panel for the check variables form, prefilled. */
const scriptPanelView = ref<"env" | "variables">("env");
const checkVariablesPanelRef = ref<InstanceType<typeof CheckVariablesPanel> | null>(null);
function onScriptAddVariable(name: string) {
  scriptPanelView.value = "variables";
  variablesPanelOpen.value = true;
  nextTick(() => checkVariablesPanelRef.value?.openAdd(name));
}
function closeScriptVariablesForm() {
  scriptPanelView.value = "env";
}

function continueWithScript() {
  if (!validateGateUrl()) return;
  commitGate();
  autoRecord.value = false;
  phase.value = "editor";
}

// A template refusal is about the stored pick; a new pick clears it.
watch(
  () => check.value.template,
  () => {
    if (!validationErrors.value.template) return;
    const { template: _cleared, ...rest } = validationErrors.value;
    validationErrors.value = rest;
  },
);

/** The one child-journey cache, shared with `BrowserJourney` so preview and count never drift. */
const childrenCache = ref<Map<string, ChildJourney>>(new Map());

/** Child ids the prefetch was refused (403) — the journey marks them without a second GET. */
const refusedChildIds = ref<Set<string>>(new Set());

/** Child ids the prefetch found deleted (404), with the same life cycle as `refusedChildIds`. */
const missingChildIds = ref<Set<string>>(new Set());

/** The saved check's run-time allowance; undefined in create mode means the server default. */
const journeyBudgetMs = ref<number | undefined>();

/** Every name a `{{placeholder}}` can resolve to: the server accepts variables and secrets alike. */
const definedNames = computed(() =>
  [...(check.value.variables ?? []), ...(check.value.secrets ?? [])].map((v) => v.name.trim()),
);

/** Composed-child id to reference row for the run on screen, so child results fold back. */
const expansionMap = ref<ExpansionMap | undefined>(undefined);

/** Steps the journey runs with every reference expanded: the unit of the warning and the cap. */
const executedStepCount = computed(() => {
  try {
    return expandJourney(check.value.journey, childrenCache.value).steps.length;
  } catch {
    // `journey.length` is an AUTHORED count and cannot answer a question asked in executed steps.
    return undefined;
  }
});

/** Under Configure's Starting URL, only while the run would not open it (skip rule A1). */
const targetHint = computed(() =>
  opensStartingUrl(check.value.journey, childrenCache.value)
    ? undefined
    : t("synthetics.checkDetails.startingUrlNotOpened"),
);

/** Referenced ids as a stable string, so the watcher refetches only when the set changes. */
const subtestIdsSignature = computed(() =>
  [
    ...new Set(
      check.value.journey.filter((s) => s.action === "subtest").map((s) => s.subtest?.id ?? ""),
    ),
  ]
    .filter(Boolean)
    .sort()
    .join(","),
);

/** Loads children once named: the usage count, warning and preview render before any replay. */
watch(
  subtestIdsSignature,
  async () => {
    try {
      const loaded = await loadChildren(check.value.journey, loadChild);
      for (const [id, child] of loaded) childrenCache.value.set(id, child);
    } catch (err) {
      console.error("[synthetics] failed to load referenced check(s)", err);
    }
  },
  { immediate: true },
);

// Only new checks fall back; a direct grant can reach a saved check in an unlisted folder.
watch(
  [folders, foldersLoaded, () => check.value.folder],
  () => {
    if (!foldersLoaded.value || props.editId) return;
    const folderId = check.value.folder;
    if (folders.value.some((f) => f.folderId === folderId)) return;
    const folder = selectSyntheticsFolder(folders.value) ?? "";
    if (folder === folderId) return;
    check.value = { ...check.value, folder };
    if (folderId) {
      validationErrors.value = {
        ...validationErrors.value,
        folder: t("synthetics.validation.folderUnavailable", { folder: folderId }),
      };
    }
  },
  { immediate: true },
);

function commitGate() {
  check.value = { ...check.value, url: startUrl.value, name: checkName.value };
  isDirty.value = true;
}

function validateGateUrl() {
  const result = gateSchema.value.shape.url.safeParse(startUrl.value.trim());
  urlError.value = result.success ? "" : (result.error.issues[0]?.message ?? "");
  return result.success;
}

function clearUrlError() {
  urlError.value = "";
}

const isGateUrlValid = computed(() => {
  const trimmed = startUrl.value.trim();
  if (!trimmed) return false;
  return gateSchema.value.shape.url.safeParse(trimmed).success;
});

async function onRecordClick() {
  if (!validateGateUrl()) return;
  commitGate();
  const installed = await probeExtension();
  extensionReady.value = installed;
  if (installed) {
    autoRecord.value = true;
    phase.value = "editor";
  } else {
    // Mirror the gate fields into the query so the setup flow's own
    // "refresh this page" step restores them and returns to this phase.
    router.replace({
      query: {
        ...route.query,
        url: startUrl.value.trim(),
        name: checkName.value.trim() || undefined,
        [SETUP_QUERY_PARAM]: "1",
      },
    });
    phase.value = "extension-setup";
  }
}

function buildManually() {
  if (!validateGateUrl()) return;
  commitGate();
  autoRecord.value = false;
  phase.value = "editor";
}

function onExtensionSetupRecord() {
  extensionReady.value = true;
  autoRecord.value = true;
  phase.value = "editor";
}

function onExtensionSetupSkip() {
  autoRecord.value = false;
  phase.value = "editor";
}

const isSaving = ref(false);
const apiPayload = computed(() => buildCreateBrowserTestPayload(check.value));

// ── Unsaved changes guard ───────────────────────────────────────────────────
const isDirty = ref(false);

// Create mode only: edit mode compares against the saved check instead.
watch(
  () => check.value.journey.length,
  (len) => {
    if (len > 0 && !props.editId) isDirty.value = true;
  },
);

/** Edit mode compares against the saved check, so a load is clean and an undone edit clears. */
const hasUnsavedChanges = computed(() => {
  if (!props.editId) return isDirty.value;
  if (!savedCheck.value) return false;
  return browserCheckChanged(check.value, savedCheck.value);
});

function onConfigureUpdate(val: BrowserCheck) {
  // A reader without Q1 sees a script check read-only; the server would refuse any change.
  if (scriptReadOnly.value) return;
  check.value = val;
  isDirty.value = true;
}

function stopActiveExtension() {
  const journey = journeyRef.value;
  // BrowserJourney owns the recorder instance — check and stop via exposed methods
  if (journey?.stopActiveRecording()) {
    /* recording was stopped */
  }
  // "stopping" counts as live: the extension has been asked to stop but has not confirmed,
  // so navigating away without the fire-and-forget stop can still orphan the replay.
  if (recorder.replayPhase.value === "running" || recorder.replayPhase.value === "stopping") {
    recorder.stopReplayAndForget();
  }
}

interface BrowserTestDraft {
  check: BrowserCheck;
  currentStep: number;
  journeyStepDone: boolean;
}

const browserDraft = useEditorDraft<BrowserTestDraft>({
  kind: "synthetic_browser",
  entityLabel: () => t("common.editorDraft.entities.synthetic_browser"),
  entityId: () => props.editId ?? null,
  snapshot: () => ({
    check: check.value,
    currentStep: currentStep.value,
    journeyStepDone: journeyStepDone.value,
  }),
  apply: (data) => {
    // A restored journey opens still: nothing records or replays until the author asks.
    autoRecord.value = false;
    check.value = refillTypedStepWires(data.check);
    checkName.value = data.check.name;
    startUrl.value = data.check.url;
    journeyStepDone.value = data.journeyStepDone;
    currentStep.value = data.currentStep;
    isDirty.value = true;
    phase.value = "editor";
  },
  base: () => serverCheck,
  // The base is the check alone, not the draft's wrapper, so the draft's own redaction cannot run on it.
  redactBase: (base) => redactCheckDraftSecrets(base as BrowserCheck).data,
  // Read-only: nothing to keep, so the leave dialog never offers a Save the server refuses.
  hasChanges: () => !scriptReadOnly.value && hasUnsavedChanges.value,
  save: saveFromLeaveDialog,
  redact: (data) => {
    const redacted = redactCheckDraftSecrets(data.check, "/check");
    return { data: { ...data, check: redacted.data }, paths: redacted.paths };
  },
  describeRedacted: (paths, data) =>
    describeCheckRedacted(paths, data.check, t, {
      pointerPrefix: "/check",
      urlLabel: t("common.editorDraft.startingUrlField"),
    }),
  // Only an id change leaves this check: a query-only update (the setup `router.replace`) must pass.
  leaveOnRouteUpdate: (to, from) => to.params.id !== from.params.id,
});

const secretRefusal = ref<SecretRefusal | null>(null);
// `store_ready` is the latched gate: only then does the server refuse write-only names in a URL.
const writeOnlyLive = useSecretPickerShown();
const secretConsumer = useSecretConsumer(
  computed(() => (store.state as any).selectedOrganization?.identifier ?? ""),
  ref("synthetics_check" as const),
  computed(() => (writeOnlyLive.value ? checkRefTexts(check.value) : [])),
  computed(() => check.value.url),
  computed(() => props.editId ?? ""),
);

/** First-use pins and allowlist options for refs typed or picked into this check (§3.6.1). */
async function secretBindsBody(): Promise<{ secret_binds?: SecretBind[] }> {
  await secretConsumer.loadPicked(props.editId ?? "").catch(() => undefined);
  const binds = await secretConsumer.binds();
  return binds.length ? { secret_binds: binds } : {};
}

const urlRefusalText = (refusal: UrlRefusal): string => {
  const params = { name: refusal.name, code: raw(refusal.code) };
  return refusal.kind === "secret"
    ? t("secrets.checkFields.urlSecretBrowser", params)
    : t("secrets.checkFields.urlSecureVariableBrowser", params);
};

/** A URL never carries a secret or a write-only placeholder: run results show the full URL. */
const secretFieldErrors = computed((): Record<string, string> => {
  const refusal = urlRefRefusal(
    check.value.url ?? "",
    secureNames(check.value),
    writeOnlyLive.value,
  );
  return refusal ? { url: urlRefusalText(refusal) } : {};
});

/** A changed secret the draft did not keep is flagged on its field until it is typed again. */
const reentryErrors = computed<Record<string, string>>(() =>
  Object.fromEntries(
    browserDraft
      .pendingReentries()
      .map((path) => [reentryValidationKey(path, "/check"), t("common.editorDraft.reenterField")]),
  ),
);

// Registered after the draft guards, so a recording or replay stops only once the leave goes ahead.
onBeforeRouteLeave(() => {
  stopActiveExtension();
  return true;
});
onBeforeRouteUpdate((to, from) => {
  if (to.params.id !== from.params.id) stopActiveExtension();
  return true;
});

/** The setup checklist's reload carries the gate fields in the query, so a draft holding nothing else is redundant. */
function dropDraftCarriedByQuery() {
  if (typeof route.query.url !== "string" || !route.query.url) return;
  const scope: EditorDraftScope = {
    kind: "synthetic_browser",
    org: orgIdentifier.value,
    entityId: null,
    userEmail: String(store.state.userInfo?.email ?? ""),
  };
  const stored = readEditorDraft<BrowserTestDraft>(scope)?.data.check;
  if (!stored) return;
  const comparable = (value: BrowserCheck) =>
    stableStringify({ ...value, url: (value.url ?? "").trim(), name: (value.name ?? "").trim() });
  // The draft is stored redacted, so the reloaded check is compared in the same form.
  // Before the list lands no folder is picked, so only an unpicked or "default" draft folder is carried.
  const reloaded = redactCheckDraftSecrets({
    ...check.value,
    folder: check.value.folder || (stored.folder === "default" ? stored.folder : ""),
    url: startUrl.value,
    name: checkName.value,
  }).data;
  if (comparable(stored) === comparable(reloaded)) deleteEditorDraft(scope);
}

/** A check missing from this org takes its drafts there with it. */
function forgetMissingCheck() {
  browserDraft.discard();
  if (props.editId) {
    deleteEditorDraftsFor({
      kind: "synthetic_browser",
      org: orgIdentifier.value,
      entityId: props.editId,
    });
  }
  toast({ variant: "warning", message: t("synthetics.newCheck.notFoundInOrg") });
}

function leaveMissingCheck() {
  forgetMissingCheck();
  router.push(backTo.value);
}

/** The leave dialog's Save; a save that first needs the used-by confirmation keeps the author here. */
async function saveFromLeaveDialog(): Promise<boolean> {
  let saved = false;
  await checkUsageThenSave(async () => {
    saved = await persist("leaveDialog");
  });
  return saved;
}

onMounted(() => {
  window.addEventListener("beforeunload", beforeUnloadHandler);
});

onBeforeUnmount(() => {
  window.removeEventListener("beforeunload", beforeUnloadHandler);
  recorder.cleanup();
});

function beforeUnloadHandler(e: BeforeUnloadEvent) {
  if (!hasUnsavedChanges.value) return;
  // Sync stop the extension before the page goes away
  stopActiveExtension();
  e.preventDefault();
}

function urlHost(url: string | undefined): string | null {
  try {
    return new URL(url ?? "").host || null;
  } catch {
    return null;
  }
}

/** The hosts the journey's navigates go to, when none of them is the Starting URL's; null otherwise. */
function startUrlHostMismatch(): { host: string; other: string } | null {
  const host = urlHost(check.value.url);
  const navigateHosts = check.value.journey
    .filter((step) => step.action === "navigate")
    .map((step) => urlHost(step.value))
    .filter((h): h is string => !!h);
  if (!host || navigateHosts.length === 0 || navigateHosts.includes(host)) return null;
  return { host, other: navigateHosts[0] };
}

/**
 * Validates and persists the check. Owns validation, the API call and all
 * toasts — but deliberately NOT navigation, so the footer buttons can decide
 * where to go afterwards (stay on Configure vs. return to the checks list).
 * Returns true only when the check was actually written, or is gone and the leave dialog may go on.
 */
async function persist(after: "stay" | "exit" | "leaveDialog"): Promise<boolean> {
  // ── Pre-save validation ───────────────────────────────────────────
  validationErrors.value = {};
  const pending = browserDraft.pendingReentries();
  if (pending.length) {
    const journeyIssues = pending.flatMap((path) => {
      const step = /^\/check\/journey\/(\d+)\/value$/.exec(path);
      return step
        ? [
            {
              path: ["journey", Number(step[1]), "value"],
              message: t("common.editorDraft.reenterField"),
            },
          ]
        : [];
    });
    journeyFieldIssues.value = journeyIssues;
    currentStep.value = journeyIssues.length === pending.length ? 1 : 2;
    toast({ variant: "error", message: t("common.editorDraft.reenterBeforeSave") });
    return false;
  }
  if (secretFieldErrors.value.url) {
    validationErrors.value = { ...secretFieldErrors.value };
    currentStep.value = 2;
    toast({ variant: "error", message: raw(secretFieldErrors.value.url) });
    return false;
  }
  const stepRefusal = stepUrlRefusal(check.value, writeOnlyLive.value);
  if (stepRefusal) {
    const message = urlRefusalText(stepRefusal.refusal);
    journeyFieldIssues.value = [{ path: ["journey", stepRefusal.index, "value"], message }];
    currentStep.value = 1;
    toast({ variant: "error", message: raw(message) });
    return false;
  }
  secretRefusal.value = null;
  if (isScriptMode.value && check.value.script) {
    const scriptIssues = validateScriptForSave(check.value.script, check.value.url);
    if (scriptIssues.targetName) {
      validationErrors.value = {
        url: t("synthetics.script.target.notInEnv", { name: scriptIssues.targetName }),
      };
      currentStep.value = 2;
      toast({ variant: "error", message: t("synthetics.validation.fixHighlightedFields") });
      return false;
    }
    const messages = {
      filename: scriptIssues.filename && t("synthetics.script.editor.filenameInvalid"),
      source:
        scriptIssues.source === "empty"
          ? t("synthetics.script.editor.emptySource")
          : scriptIssues.source === "tooLarge"
            ? t("synthetics.script.editor.tooLarge")
            : undefined,
      grep: scriptIssues.grep && t("synthetics.script.grep.tooLong"),
    };
    scriptErrors.value = {
      ...(messages.filename && { filename: messages.filename }),
      ...(messages.source && { source: messages.source }),
      ...(messages.grep && { grep: messages.grep }),
    };
    if (Object.keys(scriptErrors.value).length) {
      currentStep.value = scriptErrors.value.grep && !scriptErrors.value.filename ? 2 : 1;
      if (scriptErrors.value.source) currentStep.value = 1;
      toast({ variant: "error", message: t("synthetics.validation.fixHighlightedFields") });
      return false;
    }
  }
  const toValidate = {
    name: check.value.name,
    url: check.value.url,
    locations: check.value.locations,
    journey: check.value.journey,
  };
  const result = saveSchema.value.safeParse(toValidate);
  if (!result.success) {
    const errors: Record<string, string> = {};
    for (const issue of result.error.issues) {
      const path = issue.path.join(".");
      if (!errors[path]) errors[path] = issue.message;
    }
    validationErrors.value = errors;
    // Switch to the relevant tab so inline errors are visible
    if (errors["name"] || errors["url"] || errors["locations"]) {
      currentStep.value = 2;
    } else if (Object.keys(errors).some((k) => k.startsWith("journey."))) {
      // Step errors — switch to the Journey tab so the expanded rows are on screen.
      currentStep.value = 1;
    }
    // Hand every step-scoped issue to the journey so it renders against the field
    // it names, rather than only as the toast below. Done unconditionally: a
    // journey issue can coexist with a Details-tab one, and the author should find
    // both waiting when they switch tabs.
    //
    // State, not a method call. OStepper is a wizard, so BrowserJourney is not
    // mounted unless the Journey step is active — and create mode's only Save
    // button lives on Configure. `journeyRef` was null there, so the push was
    // swallowed by `?.` and the toast fired alone. Assigning the issues lets them
    // wait for whenever the journey next renders.
    journeyFieldIssues.value = result.error.issues;
    toast({
      variant: "error",
      message: t("synthetics.validation.fixHighlightedFields"),
    });
    return false;
  }

  // ── Run budget vs. job lease ──────────────────────────────────────────
  // The server rejects this too, but as unattached prose in a toast whose
  // leading remedy names a field this form does not have. Catching it here puts
  // the error on the two controls the author can actually change, and says what
  // the run would cost in minutes.
  if (runBudget.value.exceedsLease) {
    const message = t("synthetics.validation.runBudgetExceeded", {
      worstCase: formatBudgetDuration(runBudget.value.worstCaseMs),
      limit: formatBudgetDuration(leaseLimitMs.value),
      combos: runBudget.value.combos,
      attempts: runBudget.value.attempts,
      perAttempt: formatBudgetDuration(runBudget.value.perAttemptMs),
    });
    validationErrors.value = {
      retries: t("synthetics.validation.runBudgetRetriesHint", {
        limit: formatBudgetDuration(leaseLimitMs.value),
      }),
      browserDevices: message,
    };
    currentStep.value = 2;
    toast({ variant: "error", message });
    return false;
  }

  // A warning, not a block: the journey may leave the Starting URL on purpose.
  const mismatch = startUrlHostMismatch();
  if (mismatch) {
    toast({
      variant: "warning",
      message: t("synthetics.validation.startUrlHostMismatch", mismatch),
    });
  }

  isSaving.value = true;
  validationErrors.value = {};
  // The parse just succeeded, so any message a previous failed save left on a
  // step field is now false. It was only ever written on the failure branch, so
  // without this it stayed red — and, since a field error force-expands its row,
  // kept re-opening steps that are correct.
  journeyFieldIssues.value = [];
  const dismiss = toast({
    variant: "loading",
    message: t("synthetics.newCheck.saving"),
    timeout: 0,
  });
  // A refusal names the template sent; a pick made during the request is not the one refused.
  const submittedTemplate = check.value.template ?? null;
  // The payload drops the template without a destination; read now, the user can edit during the save.
  const sentNullTemplate = !check.value.notifications?.destinations?.length;
  // The agent refuses every run of a broken signature, so the check does not keep it.
  check.value = withoutStaleSignature(check.value, signatureBaseline.value);
  try {
    const payload = {
      ...apiPayload.value,
      ...(secretConsumer.hasRef.value ? await secretBindsBody() : {}),
    };
    if (props.editId) {
      await saveMonitor.mutateAsync({
        id: props.editId,
        payload,
        folderId: check.value.folder,
      });
      dismiss();
      toast({ variant: "success", message: t("synthetics.newCheck.updated") });
    } else {
      await saveMonitor.mutateAsync({
        payload,
        folderId: check.value.folder,
      });
      dismiss();
      toast({ variant: "success", message: t("synthetics.newCheck.saved") });
    }
    isDirty.value = false;
    // With no destination the payload sent a null template, so the hidden name must not come back.
    if (sentNullTemplate && submittedTemplate && check.value.template === submittedTemplate) {
      check.value = { ...check.value, template: null };
    }
    savedCheck.value = cloneDeep(check.value);
    if (props.editId && after === "stay") await refreshServerCheck(props.editId);
    browserDraft.markSaved();
    return true;
  } catch (err: any) {
    dismiss();
    if (err?.response?.status === 404) {
      // The leave guard is still pending, so a deleted check lets that navigation go on instead of opening the list.
      if (after === "leaveDialog") {
        forgetMissingCheck();
        return true;
      }
      // Already navigated away — the caller must not push on top of this.
      leaveMissingCheck();
      return false;
    }
    if (mapReferencedSaveConflict(err)) return false;
    if (mapCompositionSaveError(err)) return false;
    const refusal = refusalFrom(err);
    if (refusal) {
      secretRefusal.value = refusal;
      return false;
    }
    const templateError = templateBindingError(err);
    if (templateError && (check.value.template ?? null) === submittedTemplate) {
      validationErrors.value = { ...validationErrors.value, template: templateError };
      // The picker is on Configure; Journey cannot reach an unfinished step.
      currentStep.value = 2;
    }
    toast({
      variant: "error",
      message: err?.response?.data?.message || t("synthetics.newCheck.saveFailed"),
    });
    console.error("[synthetics] save failed", loggableError(err));
    return false;
  } finally {
    isSaving.value = false;
    // The editor stays mounted, so its observer would keep the submitted write-only values.
    saveMonitor.reset();
  }
}

/** The server's step index points into the expanded journey, so failures map by child name. */
function mapCompositionSaveError(err: any): boolean {
  const message: string = err?.response?.data?.message ?? "";
  if (
    err?.response?.status !== 400 ||
    !(
      message.startsWith("validation: config.steps") ||
      message.startsWith("validation: expanded journey")
    )
  ) {
    return false;
  }
  const matched = check.value.journey.find((step) => {
    if (step.action !== "subtest") return false;
    const name = step.subtest?.name || childrenCache.value.get(step.subtest?.id ?? "")?.name;
    return !!name && message.includes(name);
  });
  if (matched) {
    const idx = check.value.journey.indexOf(matched);
    journeyFieldIssues.value = [{ path: ["journey", idx], message }];
    toast({
      variant: "error",
      message: t("synthetics.validation.compositionChildFailed", {
        name: matched.subtest?.name || matched.name || "",
      }),
    });
  } else {
    toast({
      variant: "error",
      message: message ? raw(message) : t("synthetics.newCheck.saveFailed"),
    });
  }
  return true;
}

// A save-time 409 only occurs in a race: something referenced this check after it was loaded.
const saveBlockedInfo = ref<{ references: UsedByReference[]; hidden: number } | null>(null);
const saveBlockedOpen = computed({
  get: () => saveBlockedInfo.value !== null,
  set: (open: boolean) => {
    if (!open) saveBlockedInfo.value = null;
  },
});

/** Renders the 409 body's references through the delete flow's used-by presentation. */
function mapReferencedSaveConflict(err: any): boolean {
  const data = err?.response?.data;
  if (
    err?.response?.status !== 409 ||
    (data?.code !== "child_referenced" && data?.code !== "referenced_check_cannot_hold_subtest")
  ) {
    return false;
  }
  saveBlockedInfo.value = {
    references: (data.references ?? []) as UsedByReference[],
    hidden: data.hidden_reference_count ?? 0,
  };
  return true;
}

// ── Selection state (synced from BrowserJourney) ───────────────────────────
const journeyRef = ref<InstanceType<typeof BrowserJourney>>();

/**
 * Save-time zod issues for the journey, handed down as a prop.
 *
 * Owned here rather than pushed into the child because the child is unmounted
 * whenever the Journey step is not the active one (OStepper is a wizard). See the
 * assignment in `persist`.
 */
const journeyFieldIssues = ref<{ path: PropertyKey[]; message: string }[]>([]);
const journeySelectionState = ref<{ count: number; isRecording: boolean; ids: string[] }>({
  count: 0,
  isRecording: false,
  ids: [],
});
const showBulkDeleteDialog = ref(false);

const maxSteps = computed(() => browserMaxSteps(store.state.zoConfig));

/** Load-time lookup only; the save-time `checkUsageThenSave` asks again on its own. */
const referencedByState = ref<ReferencedByState>("none");
/** The header's number; the tri-state above cannot carry it. */
const referencedByCount = ref(0);
const referencedByList = ref<{ id: string; name: string; folder_id: string }[]>([]);
const referencedByHidden = ref(0);
const showExtractDialog = ref(false);

async function loadReferencedBy(id: string) {
  referencedByState.value = "pending";
  try {
    const org = store.state.selectedOrganization.identifier;
    const res = await syntheticsService.referencedBy(org, id);
    referencedByList.value = res.data?.references ?? [];
    referencedByHidden.value = res.data?.hidden_reference_count ?? 0;
    const count = referencedByList.value.length + referencedByHidden.value;
    referencedByCount.value = count;
    referencedByState.value = count > 0 ? "some" : "none";
  } catch (err) {
    console.error("[synthetics] referencedBy lookup failed", err);
    referencedByCount.value = 0;
    referencedByList.value = [];
    referencedByHidden.value = 0;
    referencedByState.value = "unknown";
  }
}

function retryReferencedBy() {
  if (props.editId) void loadReferencedBy(props.editId);
}

const extractEligibilityResult = computed<ExtractEligibility>(() =>
  extractEligibility({
    steps: check.value.journey,
    selectedIds: new Set(journeySelectionState.value.ids),
    filterActive: journeyRef.value?.filterActive ?? false,
    referencedBy: props.editId ? referencedByState.value : "none",
    definedNames: new Set(definedNames.value),
  }),
);
const extractRange = computed(() =>
  extractEligibilityResult.value.ok ? extractEligibilityResult.value.range : [],
);
const extractAnchor = computed(() =>
  extractEligibilityResult.value.ok ? extractEligibilityResult.value.anchor : 0,
);
const extractVariables = computed(() => splitVariablesForChild(check.value, extractRange.value));
// A direct grant can open a parent in an unlisted folder, which the picker cannot offer.
const extractDefaultFolder = computed(() => {
  const folder = check.value.folder;
  // Until the list loads, the saved check's own folder is the only one known to be valid.
  if (!foldersLoaded.value) return folder ?? "";
  if (folder && folders.value.some((f) => f.folderId === folder)) return folder;
  return selectSyntheticsFolder(folders.value) ?? "";
});

function openExtractDialog() {
  if (extractEligibilityResult.value.ok) showExtractDialog.value = true;
}

function extractCreateError(err: unknown, folderId: string): Error {
  const response = (err as { response?: { status?: number; data?: { message?: string } } })
    .response;
  if (response?.status === 403) {
    const folder = folders.value.find((f) => f.folderId === folderId)?.name ?? folderId;
    return new Error(t("synthetics.journey.extract.folderForbidden", { folder }));
  }
  return new Error(raw(response?.data?.message) || t("synthetics.newCheck.saveFailed"));
}

/** Rejects so the dialog shows the message and stays open; the parent is only touched after the child exists. */
async function onExtractSubmit(values: ExtractForm) {
  const elig = extractEligibilityResult.value;
  if (!elig.ok) return;
  const org = store.state.selectedOrganization.identifier;
  const child = buildExtractedChildCheck({
    parent: check.value,
    range: elig.range,
    name: values.name,
    folder: values.folder,
    locations: values.locations ?? check.value.locations,
    schedule: values.schedule ?? check.value.schedule,
  });
  let id: string;
  try {
    const res = await saveMonitor.mutateAsync({
      payload: buildCreateBrowserTestPayload(child),
      folderId: values.folder,
    });
    id = res.data.id;
  } catch (err) {
    throw extractCreateError(err, values.folder);
  } finally {
    saveMonitor.reset();
  }
  childrenCache.value.set(id, {
    id,
    name: child.name,
    folderId: values.folder,
    steps: child.journey,
  });
  try {
    journeyRef.value!.replaceRangeWithSubtest(
      { anchor: elig.anchor, count: elig.range.length },
      { id, name: child.name },
    );
  } catch (err) {
    // The cache entry must roll back with the child, or it would serve steps for a deleted check.
    childrenCache.value.delete(id);
    await syntheticsService.delete(org, id, values.folder).catch(() => {
      toast({
        variant: "error",
        message: t("synthetics.journey.extract.orphan", { name: child.name }),
      });
    });
    // The create's own invalidation already ran, so the list would keep the deleted child.
    await queryClient.invalidateQueries({ queryKey: syntheticsKeys.monitorsAll(org) });
    throw err;
  }
  // The length watcher misses a one-step range, whose splice keeps the length.
  isDirty.value = true;
  toast({
    variant: "success",
    message: t("synthetics.journey.extract.created", { name: child.name }),
  });
  showExtractDialog.value = false;
}

function onDeleteSelected() {
  journeyRef.value?.deleteSelectedSteps();
  showBulkDeleteDialog.value = false;
}

function onContinueToConfigure() {
  // Validate step selectors before allowing transition
  const valid = journeyRef.value?.validateStepSelectors?.() ?? true;
  if (!valid) return;
  journeyStepDone.value = true;
  currentStep.value = 2;
}

// Saving a referenced check can break its parents, so the author confirms that case first.
interface UsedByReference {
  id: string;
  name: string;
  folder_id: string;
  undefined_placeholders?: string[];
}
const usedByInfo = ref<{
  references: UsedByReference[];
  hidden: number;
  names: string[];
} | null>(null);
const usedByDialogOpen = computed({
  get: () => usedByInfo.value !== null,
  set: (open: boolean) => {
    if (!open) {
      usedByInfo.value = null;
      pendingSaveAction = null;
    }
  },
});
/** Built here, not in the template: a `{{NAME}}` literal inside a mustache breaks the parser. */
const usedByNames = computed(() =>
  (usedByInfo.value?.names ?? []).map((name) => "{{" + name + "}}").join(", "),
);
let pendingSaveAction: (() => Promise<void>) | null = null;

/** Only the names this edit adds; the full set would re-report parents that were already broken. */
const addedPlaceholders = computed(() => {
  const before = new Set(placeholdersIn(savedCheck.value?.journey ?? []));
  return placeholdersIn(check.value.journey).filter((name) => !before.has(name));
});

/** A failed `referencedBy` lookup must not block the save; it proceeds as unreferenced. */
async function checkUsageThenSave(afterPersist: () => Promise<void>) {
  // Before the usage lookup, so an over-cap save sends no request at all.
  if (executedStepCount.value !== undefined && executedStepCount.value > maxSteps.value) {
    currentStep.value = 1;
    toast({ variant: "error", message: t("synthetics.validation.subtestCap") });
    nextTick(() => journeyRef.value?.revealCapNotice());
    return;
  }
  const names = addedPlaceholders.value;
  // An edit that adds no placeholder cannot break a parent, so it asks nothing.
  if (!check.value.id || names.length === 0) {
    await afterPersist();
    return;
  }
  try {
    const org = store.state.selectedOrganization.identifier;
    const res = await syntheticsService.referencedBy(org, check.value.id, names);
    const references = ((res.data?.references ?? []) as UsedByReference[]).filter(
      (ref) => (ref.undefined_placeholders ?? []).length > 0,
    );
    const hidden = res.data?.hidden_reference_count ?? 0;
    if (references.length > 0) {
      usedByInfo.value = { references, hidden, names };
      pendingSaveAction = afterPersist;
      return;
    }
  } catch (err) {
    console.error("[synthetics] referencedBy check failed", err);
  }
  await afterPersist();
}

async function confirmUsedBySave() {
  const action = pendingSaveAction;
  usedByInfo.value = null;
  pendingSaveAction = null;
  if (action) await action();
}

/** Edit mode, Journey step: persist, then move on to Configure. */
async function onSaveAndContinue() {
  await checkUsageThenSave(async () => {
    if (!(await persist("stay"))) return;
    journeyStepDone.value = true;
    currentStep.value = 2;
  });
}

/** Persist, then return to the checks list. */
async function onSaveAndExit() {
  await checkUsageThenSave(async () => {
    if (!(await persist("exit"))) return;
    router.push(backTo.value);
  });
}

// ── Replay — uses the composable's phase-based state machine ────────────────
/** Local unwraps so the template can read these without `.value`. */
const replayPhase = computed(() => recorder.replayPhase.value);
const stepResults = computed(() => recorder.stepResults);
const activeStepId = computed(() => recorder.activeStepId.value);
/**
 * The replay failed BEFORE any step ran — nothing streamed back, so this is a
 * pre-flight problem (window, permissions, an unmappable step) rather than a
 * journey that failed on the page.
 */
const preflightFailure = computed<ReplayResponse | null>(() => {
  const res = recorder.replayResult.value;
  return recorder.replayPhase.value === "idle" &&
    res != null &&
    !res.success &&
    !res.stopped &&
    recorder.stepResults.size === 0
    ? res
    : null;
});

/** WHICH pre-flight problem — see `classifyPreflightFailure`. */
const blockedReason = computed<BlockedReason | null>(() =>
  preflightFailure.value ? classifyPreflightFailure(preflightFailure.value.error) : null,
);

/** The raw extension message, shown verbatim on the generic pre-flight card. */
const blockedDetail = computed(() => preflightFailure.value?.error ?? "");

function onReplay() {
  // Replay ships the journey to the extension as-is, so a step with no locator
  // reaches Playwright as an empty selector and kills the run before step 1 —
  // which then surfaced as a pre-flight failure with a misleading cause. This
  // is the same gate "Continue to configure" already applies; it points at the
  // offending step instead.
  if (!validateJourneyBeforeReplay()) return;
  runReplay(check.value.journey);
}

/**
 * Replay only the first `upTo` steps (1-based, inclusive).
 *
 * A single step cannot be replayed on its own: journey state is cumulative and the
 * extension starts every replay from the target URL, so step 5 alone would run
 * against a fresh page with none of the preceding state. A prefix IS runnable, and
 * `replay()` already takes an arbitrary WireStep[] — so slicing the journey is the
 * whole implementation, with no extension change.
 */
function onReplayUpTo(upTo: number) {
  if (!validateJourneyBeforeReplay()) return;
  runReplay(check.value.journey.slice(0, Math.max(1, upTo)));
}

/** The whole journey even for a prefix replay, so untouched later steps do not look valid. */
function validateJourneyBeforeReplay(): boolean {
  const valid = journeyRef.value?.validateStepSelectors?.() ?? true;
  if (!valid) nextReplayEnvId = undefined;
  return valid;
}

const {
  environments: sharedEnvironments,
  globals: sharedGlobals,
  loaded: sharedVariablesLoaded,
  environmentsLoaded: sharedEnvironmentsLoaded,
  refreshing: sharedVariablesRefreshing,
  refresh: fetchSharedVariables,
} = useSharedVariables();
onMounted(fetchSharedVariables);

function onVariablePromoted(name: string) {
  // The promoted row is now shared, so replay and the unbound warning need the fresh lists.
  void fetchSharedVariables();
  if (!savedCheck.value) return;
  savedCheck.value = {
    ...savedCheck.value,
    variables: (savedCheck.value.variables ?? []).filter((v) => v.name !== name),
  };
}

/** The Replay menu's choice for this session only: never written to the check. */
const replayEnvironmentOverride = ref<string | undefined>();
/** Replay resolves one environment: the menu's choice while it is still listed, else the default rule. */
const replayEnvironmentId = computed(() => {
  const chosen = replayEnvironmentOverride.value;
  const fallback = defaultReplayEnvironmentId(
    check.value.environments ?? [],
    sharedEnvironments.value,
  );
  // Global is listed only while no readable environment is pinned, so only then can it stay chosen.
  const listed =
    chosen === GLOBAL_ONLY ? fallback === GLOBAL_ONLY : !!namedEnvironment(chosen ?? "");
  return chosen !== undefined && listed ? chosen : fallback;
});

const replayMenuOptions = computed(() =>
  replayEnvironmentOptions(
    check.value.url,
    check.value.variables ?? [],
    sharedEnvironments.value,
    sharedGlobals.value,
    check.value.environments ?? [],
  ).map((option) =>
    option.id === GLOBAL_ONLY
      ? { ...option, name: t("synthetics.journey.replayValues.global") }
      : option,
  ),
);

/** A readable named environment, or undefined for Global. */
function namedEnvironment(id: string): SyntheticsEnvironment | undefined {
  return sharedEnvironments.value.find((env) => env.id === id && !env.is_global);
}

function environmentLabel(id: string): I18nText {
  const env = namedEnvironment(id);
  return env ? raw(env.name) : t("synthetics.journey.replayValues.global");
}

const replayEnvironmentLabel = computed(() => environmentLabel(replayEnvironmentId.value));

/** The url and variables one environment resolves, with `supplied` over its shared values. */
function replayInputsFor(environmentId: string, supplied: Record<string, string>) {
  return replayInputs(check.value.url, check.value.variables ?? [], {
    ...sharedPlainValues(sharedEnvironments.value, sharedGlobals.value, environmentId),
    ...supplied,
  });
}

const secrets = useReplaySecrets();
onBeforeUnmount(() => secrets.clear());

/** The url and variables replay and recording run with: typed secrets over that environment's values. */
const replayInputsForCheck = computed(() =>
  replayInputsFor(replayEnvironmentId.value, secrets.valuesFor(replayEnvironmentId.value)),
);

/** The check's variables resolved across its tiers; undefined until the shared tiers load. */
const resolvedGrouped = computed(() => {
  if (!sharedVariablesLoaded.value) return undefined;
  return buildResolvedGrouped(
    sharedEnvironments.value,
    sharedGlobals.value,
    check.value.environments ?? [],
    check.value.variables ?? [],
  );
});

/** Every name the check resolves in any of its environments; undefined until the shared tiers load. */
const knownNames = computed(() =>
  resolvedGrouped.value ? knownVariableNames(resolvedGrouped.value) : undefined,
);

/** Rows offered on `{{` in the gate, details, and step editor; every name is in knownNames. */
const variableSuggestions = computed(() =>
  resolvedGrouped.value
    ? buildVariableSuggestions(resolvedGrouped.value, check.value.variables ?? [])
    : undefined,
);

/** The texts replay substitutes, keyed by authored step number; 0 is the Starting URL. */
function replayTexts(authored: BrowserStep[], wire: WireStep[], map: ExpansionMap) {
  return [
    { step: 0, texts: [check.value.url] },
    ...wire.map((w) => ({
      step: authored.findIndex((s) => s.id === translateStepId(map, w.id)) + 1,
      texts: [w.url, w.value, w.text, w.key, w.selector, w.name],
    })),
  ];
}

/** The current journey's texts, expanded from the child cache; an unloaded child contributes none. */
const journeyReplayTexts = computed(() => {
  try {
    const { steps, map } = expandJourney(check.value.journey, childrenCache.value);
    return replayTexts(check.value.journey, journeyToWireSteps(steps), map);
  } catch {
    return replayTexts(check.value.journey, [], new Map());
  }
});

function classifyFor(
  texts: ReturnType<typeof replayTexts>,
  environmentId: string,
  supplied: Record<string, string>,
): ReplayNameStatus[] {
  return classifyReplayNames(
    texts,
    check.value.variables ?? [],
    sharedEnvironments.value,
    sharedGlobals.value,
    environmentId,
    supplied,
  );
}

/** Stored secrets the current journey needs in an environment, typed or not. */
function neededSecrets(envId: string): ReplayNameStatus[] {
  return classifyFor(journeyReplayTexts.value, envId, {}).filter((s) => s.state === "secret");
}

const replayNeededSecrets = computed(() => neededSecrets(replayEnvironmentId.value));

const typedSecretNames = computed(
  () =>
    new Set(
      replayNeededSecrets.value
        .map((s) => s.name)
        .filter((name) => secrets.valueFor(replayEnvironmentId.value, name) !== undefined),
    ),
);

/** Names recording can only reach through a stored secret, so its refusal can say so. */
const replaySecretNames = computed(
  () =>
    new Set(
      replayNeededSecrets.value
        .map((s) => s.name)
        .filter((name) => !typedSecretNames.value.has(name)),
    ),
);

const lastReplayTypedSecrets = ref<{
  envId: string;
  names: string[];
  stepByName: Record<string, number[]>;
} | null>(null);

const typedSecretReport = computed(() => {
  const last = lastReplayTypedSecrets.value;
  return last ? { names: last.names, stepByName: last.stepByName } : null;
});

/** One replay request, fixed when it is classified so an open dialog never follows the selector. */
interface PendingReplay {
  journey: BrowserStep[];
  wire: WireStep[];
  map: ExpansionMap;
  envId: string;
  supplied: Record<string, string>;
}

const missingPrompt = ref<{ pending: PendingReplay; status: ReplayNameStatus } | null>(null);
const missingOpen = ref(false);

const missingDialogProps = computed(() => {
  const prompt = missingPrompt.value;
  if (!prompt) return null;
  const env = namedEnvironment(prompt.pending.envId);
  const rows = env ? env.variables : sharedGlobals.value;
  const { steps } = prompt.status;
  return {
    name: prompt.status.name,
    environmentName: environmentLabel(prompt.pending.envId),
    isGlobal: prompt.pending.envId === GLOBAL_ONLY,
    steps,
    sharedByChecks: env?.checks_count ?? 0,
    canReplayAnyway: !steps.includes(0) && steps[0] > 1,
    existingKind: rows.find((v) => v.name === prompt.status.name)?.kind ?? null,
  };
});

/** A Global replay of a check pinned to an environment this user cannot read. */
function pinsUnreadableForGlobal(envId: string): boolean {
  return (
    envId === GLOBAL_ONLY && (check.value.environments ?? []).some((id) => !namedEnvironment(id))
  );
}

// The view's recorder error has no banner; a silent failure reads as a dead button.
function toastReplayError(err: unknown) {
  toast({ variant: "error", message: raw(err instanceof Error ? err.message : String(err)) });
}

/** Resolves once no shared-list refresh is in flight, so a gate never judges a half-loaded list. */
function sharedListsSettled(): Promise<void> {
  if (!sharedVariablesRefreshing.value) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const stop = watch(sharedVariablesRefreshing, (busy) => {
      if (busy) return;
      stop();
      resolve();
    });
  });
}

/** The environment of a replay a dialog re-runs, so it does not follow a selector change made meanwhile. */
let nextReplayEnvId: string | undefined;

/** Expanded before shipping, so the runner never sees `subtest`; `expansionMap` folds results back. */
async function runReplay(journey: BrowserStep[]) {
  const envOverride = nextReplayEnvId;
  nextReplayEnvId = undefined;
  expansionMap.value = undefined;
  let wire: WireStep[];
  let map: ExpansionMap;
  try {
    const children = await loadChildren(journey, loadChild);
    const result = expandJourney(journey, children);
    map = result.map;
    expansionMap.value = result.map;
    wire = journeyToWireSteps(result.steps);
  } catch (err) {
    toastReplayError(err);
    return;
  }
  if (wire.length === 0) return;
  await sharedListsSettled();
  const envId = envOverride ?? replayEnvironmentId.value;
  gateReplay({ journey, wire, map, envId, supplied: secrets.valuesFor(envId) });
}

/** Asks for what the replay cannot resolve, one dialog at a time, then replays. */
function gateReplay(pending: PendingReplay) {
  // Without the environment list, or with a pinned one hidden from this user, a verdict would be a guess.
  if (!sharedEnvironmentsLoaded.value || pinsUnreadableForGlobal(pending.envId)) {
    lastReplayTypedSecrets.value = null;
    startReplay(pending);
    return;
  }
  const statuses = classifyFor(
    replayTexts(pending.journey, pending.wire, pending.map),
    pending.envId,
    pending.supplied,
  );
  const missing = statuses.find((s) => s.state === "missing");
  if (missing) {
    missingPrompt.value = { pending, status: missing };
    missingOpen.value = true;
    return;
  }
  const needed = statuses.filter((s) => s.state === "secret");
  if (needed.length > 0) {
    openSecretsDialog({
      mode: "ask",
      envId: pending.envId,
      pending,
      secrets: needed.map(({ name, steps }) => ({ name, steps })),
    });
    return;
  }
  lastReplayTypedSecrets.value = typedSecretsUsed(pending, statuses);
  startReplay(pending);
}

/** The typed secrets a replay resolves through, keyed to the authored steps that use them. */
function typedSecretsUsed(pending: PendingReplay, statuses: ReplayNameStatus[]) {
  const typed = secrets.valuesFor(pending.envId);
  const used = statuses.filter((s) => Object.prototype.hasOwnProperty.call(typed, s.name));
  if (used.length === 0) return null;
  return {
    envId: pending.envId,
    names: used.map((s) => s.name),
    stepByName: Object.fromEntries(used.map((s) => [s.name, s.steps])),
  };
}

function startReplay(pending: PendingReplay) {
  const { url, variables } = replayInputsFor(pending.envId, pending.supplied);
  recorder
    .replay(
      pending.wire,
      url,
      variables,
      check.value.auth,
      check.value.headers,
      check.value.cookies,
    )
    .catch(toastReplayError);
}

async function onMissingValueSubmit(values: { value: string; secret: boolean }) {
  const prompt = missingPrompt.value;
  if (!prompt) return;
  const { pending } = prompt;
  const { name } = prompt.status;
  const env = namedEnvironment(pending.envId);
  // A named environment that left the list must not turn the write into a Global one.
  if (pending.envId !== GLOBAL_ONLY && !env) {
    toast({ variant: "error", message: t("synthetics.journey.replayValues.saveFailed") });
    return;
  }
  try {
    await saveReplayValue(env, name, values);
  } catch (err) {
    // Never logged: an axios error's `config.data` carries the typed value.
    toast({
      variant: "error",
      message: serverMessage(err) ?? t("synthetics.journey.replayValues.saveFailed"),
    });
    return;
  }
  await fetchSharedVariables();
  // The server never returns a secret, so the value is kept for this session or the re-run would ask.
  if (values.secret) secrets.set(pending.envId, name, values.value);
  pending.supplied = { ...pending.supplied, [name]: values.value };
  missingOpen.value = false;
  await nextTick();
  gateReplay(pending);
}

/** An existing row keeps its metadata and kind; a new one takes the chosen kind (Global holds no secrets). */
async function saveReplayValue(
  env: SyntheticsEnvironment | undefined,
  name: string,
  { value, secret }: { value: string; secret: boolean },
) {
  const org = store.state.selectedOrganization.identifier;
  const row = (env ? env.variables : sharedGlobals.value).find((v) => v.name === name);
  if (row) {
    const body = {
      name,
      value,
      description: row.description,
      example: row.example,
      tags: row.tags,
    };
    if (env) await syntheticsService.updateEnvironmentVariable(org, env.name, row.id, body);
    else await syntheticsService.updateGlobalVariable(org, row.id, body);
    return;
  }
  if (env) {
    const kind = secret ? "secret" : "plain";
    await syntheticsService.createEnvironmentVariable(org, env.name, { name, value, kind });
  } else {
    await syntheticsService.createGlobalVariable(org, { name, value, kind: "plain" });
  }
}

const secretsPrompt = ref<{
  mode: "ask" | "change";
  envId: string;
  pending?: PendingReplay;
  secrets: { name: string; steps: number[]; value?: string }[];
  failedAtStep?: number;
} | null>(null);
const secretsOpen = ref(false);

// A fresh dialog per open, so its fields and schema are built for the names asked for.
const secretsPromptSerial = ref(0);

function openSecretsDialog(prompt: NonNullable<typeof secretsPrompt.value>) {
  secretsPromptSerial.value += 1;
  secretsPrompt.value = prompt;
  secretsOpen.value = true;
}

/** Change mode lists every secret the journey needs there, typed ones prefilled. */
function openSecretsChange(envId: string, failedAtStep?: number) {
  openSecretsDialog({
    mode: "change",
    envId,
    failedAtStep,
    secrets: neededSecrets(envId).map(({ name, steps }) => ({
      name,
      steps,
      value: secrets.valueFor(envId, name),
    })),
  });
}

async function onSecretsSubmit(values: Record<string, string>) {
  const prompt = secretsPrompt.value;
  if (!prompt) return;
  for (const [name, value] of Object.entries(values)) secrets.set(prompt.envId, name, value);
  secretsOpen.value = false;
  await nextTick();
  if (!prompt.pending) {
    nextReplayEnvId = prompt.envId;
    journeyRef.value?.requestReplay();
    return;
  }
  prompt.pending.supplied = { ...prompt.pending.supplied, ...values };
  gateReplay(prompt.pending);
}

function onSecretsForget(names: string[]) {
  const prompt = secretsPrompt.value;
  if (!prompt) return;
  for (const name of names) secrets.forget(prompt.envId, name);
}

async function onReplayAnyway() {
  const prompt = missingPrompt.value;
  if (!prompt) return;
  const { steps } = prompt.status;
  missingOpen.value = false;
  await nextTick();
  if (steps[0] <= 1) return;
  nextReplayEnvId = prompt.pending.envId;
  journeyRef.value?.replayUpTo(steps[0] - 1);
}

/** The `loadChildren` fetcher: throws on failure, after recording a refusal or a deletion for the rows. */
async function loadChild(id: string): Promise<ChildJourney> {
  const result = await fetchChildJourney(orgIdentifier.value, id, childrenCache.value);
  const failure = result.ok ? undefined : result.failure;
  // A reference re-added after access was granted, or the child restored, must not keep its mark.
  refusedChildIds.value = withMember(refusedChildIds.value, id, failure === "refused");
  missingChildIds.value = withMember(missingChildIds.value, id, failure === "missing");
  if (!result.ok) throw result.error;
  return result.child;
}

/** The same Set when membership already matches, so no dependent re-renders for nothing. */
function withMember(set: Set<string>, id: string, member: boolean): Set<string> {
  if (set.has(id) === member) return set;
  const next = new Set(set);
  if (member) next.add(id);
  else next.delete(id);
  return next;
}

function onOpenChild(child: ChildJourney) {
  router.push(
    syntheticsEditRoute({ orgIdentifier: orgIdentifier.value, folderId: child.folderId }, child.id),
  );
}

function onStopReplay() {
  // The composable owns the stopping → stopped transition, the same way replay() owns
  // running → passed/failed. Flipping straight to "stopped" here used to claim the run
  // was over while the extension was still winding down, and left the mid-flight step
  // showing as in-progress because nothing cleared activeStepId.
  recorder.stopReplay().catch(() => {});
}

function onClearResults() {
  // Reset replay state through the composable
  recorder.replayPhase.value = "idle";
  recorder.replayResult.value = null;
  recorder.stepResults.clear();
}
</script>

<template>
  <!-- ── Non-loading: shared wrapper with page header ── -->
  <OPageLayout
    :title="raw(headerTitle)"
    class="bg-surface-base"
    :subtitle="headerSubtitle"
    :back="{
      label: t('synthetics.newCheck.back'),
      to: backTo,
      dataTest: 'synthetics-create-back-btn',
    }"
    bleed
  >
    <template v-if="referencedByCount > 0 || showStartControls" #actions>
      <JourneyUsedByPopover
        v-if="referencedByCount > 0"
        :references="referencedByList"
        :hidden="referencedByHidden"
        :folders="folders"
        :org-identifier="orgIdentifier"
      />
      <template v-if="showStartControls">
        <JourneyStartPill
          :url="check.url"
          :environments="sharedEnvironments"
          :selected-ids="check.environments ?? []"
          :check-variables="check.variables ?? []"
          :globals="sharedGlobals"
          :disabled="startControlsLocked || scriptReadOnly"
          @update:url="onConfigureUpdate({ ...check, url: $event })"
          @update:selected-ids="onConfigureUpdate({ ...check, environments: $event })"
        />
        <OButton
          ref="variablesToggleRef"
          :variant="variablesPanelOpen ? 'outline-primary' : 'outline'"
          size="icon-xs-sq"
          :aria-label="variablesToggleLabel"
          :aria-pressed="variablesPanelOpen"
          data-test="synthetics-journey-toggle-variables-btn"
          @click="variablesPanelOpen = !variablesPanelOpen"
        >
          <OTooltip :content="variablesToggleLabel" side="bottom" />
          <OIcon name="data-object" size="sm" aria-hidden="true" />
        </OButton>
      </template>
    </template>
    <!-- ── Gate phase: URL + name ── -->
    <main v-if="phase === 'gate'" class="flex flex-1 flex-col items-center justify-center">
      <div class="mx-auto w-full max-w-[48rem] px-4 py-4">
        <div class="mb-6 flex justify-center">
          <EmptyBrowserCheck :width="140" />
        </div>
        <p class="mb-4 pb-4">
          {{ t("synthetics.createBrowserTest.gateDescription") }}
        </p>

        <ScriptModeChoice
          v-if="!isCloudBuild"
          v-model="checkMode"
          :scripts-enabled="scriptsEnabled"
          :can-author="canAuthorScripts"
          class="mb-6"
        />

        <div class="mb-6">
          <label for="synthetics-start-url" class="mb-1 block">
            {{ t("synthetics.createBrowserTest.startingUrl") }}
            <span class="text-status-error-text">*</span>
          </label>
          <OTemplateInput
            id="synthetics-start-url"
            v-model="startUrl"
            :placeholder="t('synthetics.checkDetails.startingUrlPlaceholder')"
            :error="!!urlError"
            :error-message="raw(urlError)"
            :suggestions="variableSuggestions"
            data-test="synthetics-create-url-input"
            @update:model-value="clearUrlError"
            @blur="validateGateUrl"
          >
            <template #prefix>
              <OIcon name="link" size="sm" />
            </template>
            <template #suggestion="{ suggestion, active }">
              <VariableSuggestionRow :suggestion="suggestion" :active="active" />
            </template>
          </OTemplateInput>
          <small class="mt-1 block" data-test="synthetics-create-url-hint">{{
            t("synthetics.createBrowserTest.variablesHint", variablesHintParams)
          }}</small>
        </div>

        <div class="mb-4">
          <label for="synthetics-check-name" class="mb-1 block">{{
            t("synthetics.checkDetails.name")
          }}</label>
          <OInput
            id="synthetics-check-name"
            v-model="checkName"
            :placeholder="t('synthetics.checkDetails.namePlaceholder')"
            data-test="synthetics-create-name-input"
          />
          <small class="mt-1 block">{{ t("synthetics.createBrowserTest.nameHint") }}</small>
        </div>

        <div v-if="isScriptMode" class="mb-6 flex gap-3">
          <OButton
            variant="primary"
            :disabled="!isGateUrlValid"
            data-test="synthetics-create-script-continue-btn"
            @click="continueWithScript"
          >
            <template #icon-left>
              <OIcon name="code" size="sm" />
            </template>
            {{ t("synthetics.script.mode.writeScript") }}
          </OButton>
        </div>
        <div v-else class="mb-6 flex gap-3">
          <OButton
            variant="primary"
            :disabled="!isGateUrlValid"
            :loading="checkingExtension"
            data-test="synthetics-create-record-btn"
            @click="onRecordClick"
          >
            <template #icon-left>
              <OIcon name="smart-display" size="sm" />
            </template>
            {{ t("synthetics.journey.recordJourney") }}
          </OButton>
          <OButton
            variant="outline"
            :disabled="!isGateUrlValid"
            data-test="synthetics-create-build-btn"
            @click="buildManually"
          >
            <template #icon-left>
              <OIcon name="edit" size="sm" />
            </template>
            {{ t("synthetics.createBrowserTest.buildManually") }}
          </OButton>
        </div>

        <small v-if="!isScriptMode" class="flex items-center gap-1">
          <OIcon name="bolt" size="sm" aria-hidden="true" />
          {{ t("synthetics.createBrowserTest.gateFooter") }}
        </small>
      </div>
    </main>

    <!-- ── Extension setup phase (only when extension not yet installed) ── -->
    <main
      v-else-if="phase === 'extension-setup'"
      class="flex flex-1 flex-col items-center justify-center"
    >
      <div class="mx-auto w-full max-w-[48rem] px-4 py-4">
        <div class="mb-6 flex justify-center">
          <div
            class="rounded-default border-border-default bg-surface-base flex items-center justify-center border p-6"
          >
            <OIcon name="open-in-browser" size="xl" class="text-accent" aria-hidden="true" />
          </div>
        </div>

        <p class="mb-2 pb-4 text-left">
          {{ t("synthetics.createBrowserTest.setupDescription", { url: check.url }) }}
        </p>

        <ExtensionSetupChecklist
          v-model:install-ack="installAck"
          v-model:incognito-done="incognitoAllowed"
          :connected="extensionReady"
          class="mb-6"
        />

        <OButton
          variant="primary"
          size="lg"
          class="mb-3 w-full"
          :disabled="!setupAllDone"
          data-test="synthetics-setup-open-record-btn"
          icon-left="smart-display"
          @click="onExtensionSetupRecord"
        >
          {{ setupCtaLabel }}
        </OButton>

        <p v-if="setupBlockingHint" class="text-text-secondary m-0 mb-3 text-center text-xs">
          {{ setupBlockingHint }}
        </p>

        <div class="text-center">
          <OButton
            variant="ghost"
            size="sm"
            class="text-text-link text-sm underline"
            data-test="synthetics-setup-skip-link"
            @click="onExtensionSetupSkip"
          >
            {{ t("synthetics.createBrowserTest.setupSkip") }}
          </OButton>
        </div>
      </div>
    </main>

    <!-- ── Editor phase ── -->
    <template v-else>
      <CreateBrowserTestSkeleton v-if="isLoadingEdit" :rows="10" />
      <div v-else-if="loadError" class="flex flex-1 flex-col items-center justify-center">
        <OEmptyState
          preset="load-error"
          size="block"
          data-test="synthetics-create-load-error"
          @action="onLoadRetry"
        />
      </div>
      <div v-else class="flex min-h-0 flex-1 flex-col">
        <OStepper
          v-model="currentStep"
          :navigable="true"
          class="my-2 h-full min-h-0 flex-1 overflow-y-auto"
        >
          <OStep
            v-if="isScriptMode && check.script"
            :name="1"
            :title="t('synthetics.script.editor.stepTitle')"
            icon="code"
            :done="journeyStepDone"
            class="h-full!"
          >
            <OSplitter
              v-model="journeySplitter"
              :limits="journeySplitterLimits"
              :disable="!variablesPanelOpen || !isDesktop"
              :separator="variablesPanelOpen && isDesktop"
              class="h-full min-h-0"
            >
              <template #before>
                <div class="border-border-default flex h-full min-h-0 flex-col border-t">
                  <div v-if="props.editId" class="px-3 pt-3">
                    <ScriptModeChoice
                      v-model="checkMode"
                      :scripts-enabled="scriptsEnabled"
                      :can-author="canAuthorScripts"
                      locked
                    />
                  </div>
                  <ScriptEditorStep
                    :script="check.script"
                    :read-only="scriptReadOnly"
                    :chosen-locations="chosenScriptLocations"
                    :release-version="scriptRelease"
                    :signature-stale="signatureStale"
                    :filename-error="scriptErrors.filename"
                    :source-error="scriptErrors.source"
                    class="min-h-0 flex-1"
                    @update:script="onScriptUpdate"
                  />
                </div>
              </template>
              <template #separator>
                <div
                  class="hover:bg-table-resize-handle h-full w-1 border-t bg-transparent transition-colors duration-300"
                />
              </template>
              <template #after>
                <template v-if="variablesPanelOpen && isDesktop">
                  <CheckVariablesPanel
                    v-if="scriptPanelView === 'variables'"
                    ref="checkVariablesPanelRef"
                    :check="check"
                    :check-id="check.id"
                    :saved="savedCheck"
                    class="border-border-default border-t"
                    @update:check="onConfigureUpdate"
                    @promoted="onVariablePromoted"
                    @close="closeScriptVariablesForm"
                  />
                  <ScriptVariablesPanel
                    v-else
                    :source="check.script.source"
                    :env="check.script.env"
                    :options="scriptEnvOptions"
                    :read-only="scriptReadOnly"
                    class="border-border-default border-t"
                    @update:env="onScriptEnvUpdate"
                    @add-variable="onScriptAddVariable"
                    @close="closeVariablesPanel"
                  />
                </template>
              </template>
            </OSplitter>
            <!-- Phones and tablets: the same panel as a drawer from the variables button. -->
            <ODrawer
              v-if="!isDesktop"
              :open="variablesPanelOpen"
              :title="t('synthetics.script.env.title')"
              size="md"
              @update:open="
                (open: boolean) => (open ? (variablesPanelOpen = true) : closeVariablesPanel())
              "
            >
              <CheckVariablesPanel
                v-if="scriptPanelView === 'variables'"
                ref="checkVariablesPanelRef"
                :check="check"
                :check-id="check.id"
                :saved="savedCheck"
                @update:check="onConfigureUpdate"
                @promoted="onVariablePromoted"
                @close="closeScriptVariablesForm"
              />
              <ScriptVariablesPanel
                v-else
                :source="check.script.source"
                :env="check.script.env"
                :options="scriptEnvOptions"
                :read-only="scriptReadOnly"
                @update:env="onScriptEnvUpdate"
                @add-variable="onScriptAddVariable"
                @close="closeVariablesPanel"
              />
            </ODrawer>
          </OStep>
          <OStep
            v-else
            :name="1"
            :title="t('synthetics.createBrowserTest.stepJourney')"
            icon="stacked-line-chart"
            :done="journeyStepDone"
            class="h-full!"
          >
            <template #description>
              <JourneyStepCount
                :steps="check.journey"
                :children="childrenCache"
                :limit="maxSteps"
                class="max-md:hidden"
                data-test="synthetics-journey-stepper-step-count"
              />
            </template>
            <!-- Journey editor + Variables panel; the steps list scrolls in its
                 own region so the panel stays pinned. -->
            <OSplitter
              v-model="journeySplitter"
              :limits="journeySplitterLimits"
              :disable="!variablesPanelOpen"
              :separator="variablesPanelOpen"
              class="h-full min-h-0"
            >
              <template #before>
                <div class="border-border-default h-full min-h-0 overflow-y-auto border-t">
                  <!-- A saved recorded check shows its mode locked too (AC 62). -->
                  <div v-if="props.editId && !isCloudBuild && scriptsEnabled" class="px-3 pt-3">
                    <ScriptModeChoice
                      v-model="checkMode"
                      :scripts-enabled="scriptsEnabled"
                      :can-author="canAuthorScripts"
                      locked
                    />
                  </div>
                  <BrowserJourney
                    ref="journeyRef"
                    v-model="check.journey"
                    :start-url="replayInputsForCheck.url"
                    :replay-environment-label="replayEnvironmentLabel"
                    :secret-names="replaySecretNames"
                    :uses-typed-secrets="typedSecretNames.size > 0"
                    :typed-secret-report="typedSecretReport"
                    :known-variables="knownNames"
                    :variable-suggestions="variableSuggestions"
                    :extension-ready="extensionReady"
                    :can-record-from="canRecordFrom"
                    :can-record-from-failure="canRecordFromFailure"
                    :auto-record="autoRecord"
                    :replay-phase="replayPhase"
                    :step-results="stepResults"
                    :active-step-id="activeStepId"
                    :blocked-reason="blockedReason"
                    :blocked-detail="blockedDetail"
                    :field-issues="journeyFieldIssues"
                    :variables-panel-open="variablesPanelOpen"
                    :own-check-id="check.id"
                    :own-step-count="executedStepCount"
                    :journey-budget-ms="journeyBudgetMs"
                    :defined-names="definedNames"
                    :variables="replayInputsForCheck.variables"
                    :children-cache="childrenCache"
                    :refused-child-ids="refusedChildIds"
                    :missing-child-ids="missingChildIds"
                    :expansion-map="expansionMap"
                    class="h-full!"
                    @toggle-variables-panel="variablesPanelOpen = !variablesPanelOpen"
                    @open-child="onOpenChild"
                    @replay="onReplay"
                    @verify-extension="reverifyExtension"
                    @replay-up-to="onReplayUpTo"
                    @stop-replay="onStopReplay"
                    @edit-secrets="
                      (step: number) =>
                        openSecretsChange(
                          lastReplayTypedSecrets?.envId ?? replayEnvironmentId,
                          step,
                        )
                    "
                    @clear-results="onClearResults"
                    @auto-record-consumed="autoRecord = false"
                    @selection-changed="journeySelectionState = $event"
                    @locked-changed="journeyLocked = $event"
                  >
                    <template #replay-menu="{ disabled }">
                      <ReplayEnvironmentMenu
                        :options="replayMenuOptions"
                        :selected-id="replayEnvironmentId"
                        :disabled="disabled"
                        :secrets-needed="replayNeededSecrets.length"
                        :secrets-entered="typedSecretNames.size"
                        :secret-failed="!!typedSecretReport && replayPhase === 'failed'"
                        @update:selected-id="replayEnvironmentOverride = $event"
                        @edit-secrets="openSecretsChange(replayEnvironmentId)"
                      />
                    </template>
                  </BrowserJourney>
                </div>
              </template>
              <template #separator>
                <div
                  class="hover:bg-table-resize-handle h-full w-1 border-t bg-transparent transition-colors duration-300"
                />
              </template>
              <template #after>
                <CheckVariablesPanel
                  v-if="variablesPanelOpen"
                  :check="check"
                  :check-id="check.id"
                  :saved="savedCheck"
                  :child-journeys="childrenCache"
                  class="border-border-default border-t"
                  @update:check="onConfigureUpdate"
                  @promoted="onVariablePromoted"
                  @close="closeVariablesPanel"
                />
              </template>
            </OSplitter>
          </OStep>
          <OStep
            :name="2"
            :title="t('synthetics.createBrowserTest.stepConfigure')"
            icon="tune"
            :done="false"
            class="h-full!"
          >
            <CheckConfigure
              :check="check"
              check-type="browser"
              :locations="isScriptMode ? scriptLocations : locations"
              :loading-locations="locationsLoading"
              :script-mode="isScriptMode"
              :script-read-only="scriptReadOnly"
              :script-grep-error="scriptErrors.grep"
              :browsers="browsers"
              :devices="devices"
              :destinations="destinations"
              :folders="pickerFolders"
              :folders-loading="foldersLoading"
              :validation-errors="{ ...validationErrors, ...reentryErrors, ...secretFieldErrors }"
              :variable-suggestions="variableSuggestions"
              :allow-private-locations="privateLocationsEnabled"
              :target-hint="targetHint"
              :variables-panel-open="variablesPanelOpen"
              class="border-border-default w-full! border-t"
              @refresh:destinations="loadDestinations(true)"
              @update:check="onConfigureUpdate"
              @new-location="openAgentSetup()"
              @add-agent="(id: string) => openAgentSetup(id)"
              @refresh-locations="fetchLocations"
              @close-variables-panel="closeVariablesPanel"
            />
          </OStep>
        </OStepper>

        <!-- Private browser-agent setup drawer; locations reload on close so a
           freshly registered location becomes selectable without leaving. -->
        <AgentSetupDrawer
          v-if="privateLocationsEnabled"
          v-model:open="showAgentSetup"
          agent-type="browser"
          :token="agentSetup?.token"
          :org="agentSetup?.org"
          :o2-url="agentSetup?.o2_url"
          :script-url="agentSetup?.script_url"
          :install="agentSetup?.install"
          :location-id="agentSetupLocationId"
          :location-name="agentSetupLocationName"
          @update:open="
            (open: boolean) => {
              if (!open) {
                agentSetupLocationId = null;
                agentSetupLocationName = null;
              }
            }
          "
        />

        <div
          v-if="secretRefusal || secretConsumer.toBind.value.length"
          class="px-page-edge flex shrink-0 flex-col gap-3 pt-3"
        >
          <SecretBindBox
            v-if="secretConsumer.toBind.value.length"
            v-model:pins="secretConsumer.pins.value"
            v-model:allow="secretConsumer.allow.value"
            :items="secretConsumer.toBind.value"
          />
          <SecretSaveRefusal v-if="secretRefusal" :refusal="secretRefusal" />
        </div>

        <!-- Sticky footer — tab-aware, always visible -->
        <div
          class="border-border-default bg-surface-base flex shrink-0 items-center gap-2 border-t px-3 py-2.5"
        >
          <!-- Journey step: Selection actions (left) | Cancel + save/continue actions (right) -->
          <template v-if="currentStep === 1">
            <!-- Selection actions — moved from BrowserJourney, kept on the left -->
            <template v-if="journeySelectionState.count > 0 && !journeySelectionState.isRecording">
              <span class="text-text-secondary text-sm whitespace-nowrap">{{
                t("synthetics.journey.selectedCount", { count: journeySelectionState.count })
              }}</span>
              <OButton
                variant="outline-destructive"
                size="sm"
                data-test="synthetics-journey-delete-selected-btn"
                @click="showBulkDeleteDialog = true"
              >
                <template #icon-left><OIcon name="delete" size="sm" /></template>
                {{ t("synthetics.journey.delete") }}
              </OButton>
              <OButton
                variant="outline"
                size="sm"
                :aria-disabled="!extractEligibilityResult.ok"
                data-test="synthetics-extract-open-btn"
                @click="openExtractDialog"
              >
                <template #icon-left><OIcon name="git-branch" size="sm" /></template>
                {{ t("synthetics.journey.extract.action") }}
              </OButton>
              <span
                v-if="!extractEligibilityResult.ok"
                class="text-text-secondary text-xs"
                data-test="synthetics-extract-reason"
              >
                {{
                  t(`synthetics.journey.extract.reason.${extractEligibilityResult.reason}`, {
                    name: extractEligibilityResult.placeholder,
                  })
                }}
                <OButton
                  v-if="extractEligibilityResult.reason === 'referenced-unknown'"
                  variant="ghost"
                  size="sm"
                  data-test="synthetics-extract-retry-btn"
                  @click="retryReferencedBy"
                >
                  {{ t("common.retry") }}
                </OButton>
              </span>
            </template>
            <span
              v-if="hasUnsavedChanges"
              class="text-text-secondary flex items-center gap-2 text-sm"
              data-test="synthetics-journey-unsaved-indicator"
            >
              <span class="bg-accent size-2 shrink-0 rounded-full" aria-hidden="true" />
              {{ t("common.unsavedChanges") }}
            </span>
            <span class="flex-1" aria-hidden="true" />

            <OButton
              variant="ghost"
              size="sm"
              data-test="synthetics-create-cancel-btn"
              @click="router.push(backTo)"
            >
              {{ t("common.cancel") }}
            </OButton>
            <!-- Create mode: nothing to save yet — Configure holds the required fields -->
            <OButton
              v-if="!props.editId || scriptReadOnly"
              variant="outline"
              size="sm"
              data-test="synthetics-create-continue-btn"
              @click="onContinueToConfigure"
            >
              {{ t("synthetics.createBrowserTest.continue") }}
            </OButton>
            <template v-else>
              <OButton
                variant="outline"
                size="sm"
                :loading="isSaving"
                data-test="synthetics-create-save-continue-btn"
                @click="onSaveAndContinue"
              >
                {{ t("synthetics.newCheck.saveAndContinue") }}
              </OButton>
              <OButton
                variant="primary"
                size="sm"
                :loading="isSaving"
                data-test="synthetics-create-save-exit-btn"
                @click="onSaveAndExit"
              >
                {{ t("synthetics.newCheck.saveAndExit") }}
              </OButton>
            </template>
          </template>

          <!-- Configure step: Cancel | Back + Save -->
          <template v-else-if="currentStep === 2">
            <span
              v-if="hasUnsavedChanges"
              class="text-text-secondary flex items-center gap-2 text-sm"
              data-test="synthetics-journey-unsaved-indicator"
            >
              <span class="bg-accent size-2 shrink-0 rounded-full" aria-hidden="true" />
              {{ t("common.unsavedChanges") }}
            </span>
            <span class="flex-1" aria-hidden="true" />
            <OButton
              variant="ghost"
              size="sm"
              data-test="synthetics-create-cancel-btn"
              @click="router.push(backTo)"
            >
              {{ t("common.cancel") }}
            </OButton>
            <OButton
              variant="outline"
              size="sm"
              data-test="synthetics-create-back-to-journey-btn"
              @click="currentStep = 1"
            >
              {{ t("common.goBack") }}
            </OButton>
            <OButton
              v-if="!scriptReadOnly"
              variant="primary"
              size="sm"
              :loading="isSaving"
              data-test="synthetics-create-save-btn"
              @click="onSaveAndExit"
            >
              {{ t("synthetics.newCheck.saveAndExit") }}
            </OButton>
          </template>
        </div>

        <ExtractSubtestDialog
          v-if="extractEligibilityResult.ok"
          v-model:open="showExtractDialog"
          :range="extractRange"
          :anchor="extractAnchor"
          :authored-count="check.journey.length"
          :executed-count="executedStepCount"
          :parent-name="check.name"
          :parent-starting-url="check.url"
          :default-folder="extractDefaultFolder"
          :folders="folders"
          :needs-schedule="check.locations.length === 0"
          :parent-locations="check.locations"
          :parent-schedule="check.schedule"
          :location-options="locations"
          :variables="extractVariables"
          :on-submit="onExtractSubmit"
        />

        <!-- Bulk delete confirmation dialog — moved from BrowserJourney -->
        <ODialog
          v-model:open="showBulkDeleteDialog"
          size="sm"
          :title="t('synthetics.journey.bulkDeleteStepsTitle')"
          :primary-button-label="t('synthetics.journey.delete')"
          :secondary-button-label="t('common.cancel')"
          primary-button-variant="destructive"
          data-test="synthetics-journey-bulk-delete-dialog"
          @click:primary="onDeleteSelected"
          @click:secondary="showBulkDeleteDialog = false"
        >
          <p class="py-2">
            {{
              t("synthetics.journey.bulkDeleteStepsBody", { count: journeySelectionState.count })
            }}
          </p>
        </ODialog>
      </div>
    </template>

    <!-- Only when this save leaves a parent with a placeholder it does not define. -->
    <ODialog
      v-model:open="usedByDialogOpen"
      size="sm"
      :title="
        t('synthetics.save.usedByTitle', {
          name: check.name,
          count: usedByInfo?.references.length ?? 0,
        })
      "
      :primary-button-label="t('common.save')"
      :secondary-button-label="t('common.cancel')"
      data-test="synthetics-create-used-by-dialog"
      @click:primary="confirmUsedBySave"
      @click:secondary="usedByDialogOpen = false"
    >
      <div class="flex flex-col gap-3 py-1">
        <ul class="m-0 flex list-none flex-col gap-1 p-0">
          <li v-for="ref in usedByInfo?.references ?? []" :key="ref.id">
            <span class="text-sm">{{ ref.name }}</span>
          </li>
        </ul>
        <p v-if="(usedByInfo?.hidden ?? 0) > 0" class="text-text-secondary m-0 text-xs">
          {{ t("synthetics.delete.hiddenReferences", { count: usedByInfo?.hidden ?? 0 }) }}
        </p>
        <p class="m-0">{{ t("synthetics.save.usedByBody", { names: usedByNames }) }}</p>
      </div>
    </ODialog>

    <!-- Save-time 409 (§5.3 race): something referenced this check after it was loaded. -->
    <ODialog
      v-model:open="saveBlockedOpen"
      size="sm"
      :title="t('synthetics.delete.blockedTitle', { name: check.name })"
      :primary-button-label="t('common.close')"
      data-test="synthetics-create-save-blocked-dialog"
      @click:primary="saveBlockedOpen = false"
    >
      <div class="flex flex-col gap-3 py-1">
        <ul class="m-0 flex list-none flex-col gap-1 p-0">
          <li v-for="ref in saveBlockedInfo?.references ?? []" :key="ref.id">
            <span class="text-sm">{{ ref.name }}</span>
          </li>
        </ul>
        <p v-if="(saveBlockedInfo?.hidden ?? 0) > 0" class="text-text-secondary m-0 text-xs">
          {{ t("synthetics.delete.hiddenReferences", { count: saveBlockedInfo?.hidden ?? 0 }) }}
        </p>
        <p class="m-0">{{ t("synthetics.save.blockedBody") }}</p>
      </div>
    </ODialog>

    <ReplaySecretsDialog
      v-if="secretsPrompt"
      :key="secretsPromptSerial"
      v-model:open="secretsOpen"
      :mode="secretsPrompt.mode"
      :environment-name="environmentLabel(secretsPrompt.envId)"
      :secrets="secretsPrompt.secrets"
      :failed-at-step="secretsPrompt.failedAtStep"
      :on-submit="onSecretsSubmit"
      @forget="onSecretsForget"
    />

    <MissingValueDialog
      v-if="missingDialogProps"
      v-model:open="missingOpen"
      v-bind="missingDialogProps"
      :on-submit="onMissingValueSubmit"
      @replay-anyway="onReplayAnyway"
    />

    <!-- At top level so it is available in every phase, not just the editor. -->
    <EditorDraftDialogs :draft="browserDraft" />
  </OPageLayout>
</template>
