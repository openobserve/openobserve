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
//
// Create/edit view for protocol checks (http/tcp/tls/ssh) — single configure
// page, no journey step. Mirrors CreateBrowserTest's data fetching and save
// flow; the per-type request card is slotted into CheckConfigure.
import { saveMonitorMutation } from "@/services/synthetics.queries";
import { useOrgId } from "@/composables/query/useOrgId";
import { useMutation } from "@tanstack/vue-query";
import { destinationsQuery } from "@/services/alert_destination.queries";
import { queryClient } from "@/composables/query/queryClient";
import { computed, onMounted, provide, ref, watch, type Component } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useActiveFolderContext } from "@/composables/contextProviders/activeFolder";
import { raw, useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import type {
  AgentSetup,
  BrowserCheck,
  ProtocolCheck,
  ProtocolCheckType,
  SyntheticsFolder,
  SyntheticsLocation,
} from "@/types/synthetics";
import {
  buildCreateProtocolCheckPayload,
  defaultProtocolConfig,
  mapResponseToProtocolCheck,
} from "@/utils/synthetics/buildPayload";
import { getFoldersListByType } from "@/utils/commons";
import { selectSyntheticsFolder, withCheckFolder } from "@/utils/synthetics/selectFolder";
import { syntheticsListRoute } from "@/utils/synthetics/routes";
import syntheticsService from "@/services/synthetics";
import { loggableError, type SecretBind } from "@/services/secrets";
import { toast } from "@/lib/feedback/Toast/useToast";
import { templateBindingError } from "@/utils/alerts/templateBindingError";
import { useEditorDraft } from "@/composables/useEditorDraft";
import { deleteEditorDraftsFor } from "@/utils/drafts/editorDraftStore";
import {
  describeCheckRedacted,
  redactCheckDraftSecrets,
  reentryValidationKey,
} from "@/utils/synthetics/checkDraftSecrets";
import EditorDraftDialogs from "@/components/common/drafts/EditorDraftDialogs.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import SecretSaveRefusal from "@/views/Secrets/SecretSaveRefusal.vue";
import SecretBindBox from "@/views/Secrets/SecretBindBox.vue";
import {
  refusalFrom,
  useSecretConsumer,
  useSecretPickerShown,
  type SecretRefusal,
} from "@/views/Secrets/useSecretConsumer";
import { checkRefTexts, secureNames, urlRefRefusal } from "@/utils/synthetics/writeOnly";
import OButton from "@/lib/core/Button/OButton.vue";
import CheckConfigure from "@/components/synthetics/configure/CheckConfigure.vue";
import AgentSetupDrawer from "@/components/synthetic-monitoring/AgentSetupDrawer.vue";
import CreateBrowserTestSkeleton from "@/components/synthetics/CreateBrowserTestSkeleton.vue";
import CheckHttpConfig from "@/components/synthetics/configure/types/CheckHttpConfig.vue";
import CheckTcpConfig from "@/components/synthetics/configure/types/CheckTcpConfig.vue";
import CheckTlsConfig from "@/components/synthetics/configure/types/CheckTlsConfig.vue";
import CheckSshConfig from "@/components/synthetics/configure/types/CheckSshConfig.vue";
import SyntheticPrefillFrame from "@/components/synthetics/prefill/SyntheticPrefillFrame.vue";
import AfterSavePanel from "@/components/synthetics/prefill/AfterSavePanel.vue";
import SyntheticPrefillBanner from "@/components/synthetics/prefill/SyntheticPrefillBanner.vue";
import {
  SYNTHETIC_PREFILL_VIEW,
  autoObserveRoutes,
  useSyntheticPrefill,
} from "@/components/synthetics/prefill/useSyntheticPrefill";
import useBreakpoint from "@/composables/useBreakpoint";

const props = defineProps<{
  checkType: ProtocolCheckType;
  /** Present when editing an existing check. */
  editId?: string;
}>();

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

const typeConfigCards: Record<ProtocolCheckType, Component> = {
  http: CheckHttpConfig,
  tcp: CheckTcpConfig,
  tls: CheckTlsConfig,
  ssh: CheckSshConfig,
};

function makeDefaultCheck(type: ProtocolCheckType): ProtocolCheck {
  return {
    checkType: type,
    name: "",
    url: "",
    enabled: true,
    folder: "",
    tags: [],
    journey: [],
    schedule: { type: "interval", intervalValue: 5, intervalUnit: "minutes" },
    locations: [],
    retries: 0,
    waitBeforeRetrySecs: 5,
    alertIfFails: 1,
    cooldownMins: 5,
    notifications: { destinations: [] },
    rum: { collect: false, sessionReplay: false },
    capture: { screenshot: "off", trace: "off" },
    variables: [],
    ...defaultProtocolConfig(type),
  };
}

const synthPrefill = useSyntheticPrefill({ checkType: props.checkType, editId: props.editId });
const check = ref<ProtocolCheck>(synthPrefill.apply(makeDefaultCheck(props.checkType)));
useActiveFolderContext("synthetics", () => check.value.folder);
/** The check as the server returned it, kept unmodified so its draft hash is stable. */
let serverCheck: ProtocolCheck | null = null;
const isLoadingEdit = ref(false);
const isSaving = ref(false);

const headerTitle = computed(() => {
  if (synthPrefill.prefill) return t("synthetics.prefill.pageTitle");
  if (isLoadingEdit.value) return t("synthetics.createBrowserTest.loading");
  if (props.editId)
    return check.value.name || t("synthetics.newCheck.pageTitle", { label: typeLabel.value });
  return t("synthetics.newCheck.pageTitle", { label: typeLabel.value });
});
const typeLabel = computed(() => t(`synthetics.newCheck.${props.checkType}`));

// Server-driven lists, threaded down to CheckConfigure (same as browser flow).
const locations = ref<SyntheticsLocation[]>([]);
const locationsLoading = ref(false);
const destinations = ref<string[]>([]);
const folders = ref<SyntheticsFolder[]>([]);
const foldersLoading = ref(false);
const foldersLoaded = ref(false);
const loadedFolder = ref<string>();
const pickerFolders = computed(() =>
  withCheckFolder(folders.value, loadedFolder.value, t("dashboard.currentFolderLabel")),
);
/** Only ever carries `folder` today — the folder select is the one field this
 *  view can invalidate on its own. */
const validationErrors = ref<Record<string, string>>({});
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

/** A URL never carries a secret or a write-only placeholder: run results show the full URL. */
const secretFieldErrors = computed((): Record<string, string> => {
  const refusal = urlRefRefusal(
    check.value.url ?? "",
    secureNames(check.value),
    writeOnlyLive.value,
  );
  if (!refusal) return {};
  const params = { name: refusal.name, code: raw(refusal.code) };
  return {
    url:
      refusal.kind === "secret"
        ? t("secrets.checkFields.urlSecret", params)
        : t("secrets.checkFields.urlSecureVariable", params),
  };
});

const orgIdentifier = computed<string>(
  () => (store.state as any).selectedOrganization?.identifier ?? "",
);

const prefillRoutes = computed(() =>
  synthPrefill.prefill
    ? autoObserveRoutes(synthPrefill.prefill.service.name, orgIdentifier.value)
    : null,
);

/**
 * Where every exit from this wizard lands — mirrors CreateBrowserTest.backTo.
 * Tracks `check.folder` so backing out after a folder change returns to the
 * folder the check now lives in, with `org_identifier` stamped from the store.
 */
const backTo = computed(
  () =>
    prefillRoutes.value?.service ??
    syntheticsListRoute({ orgIdentifier: orgIdentifier.value, folderId: check.value.folder }),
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

async function fetchLocations() {
  locationsLoading.value = true;
  try {
    const res = await syntheticsService.getLocations(orgIdForWrites.value);
    // Protocol checks run from public locations and protocol-capable private
    // agents. Hide disabled locations, and hide private locations whose live
    // agents are browser-only (a browser agent can't run an HTTP/TCP/… check) —
    // `types` reflects live agents' capabilities, so a private location shows
    // only when it currently has an agent advertising a non-browser type.
    // Mirror of the browser page, which requires `types` to include 'browser'.
    locations.value = (((res.data ?? {}).locations ?? []) as SyntheticsLocation[]).filter(
      (l) =>
        l.enabled !== false &&
        (l.kind !== "private" ||
          (l.types ?? []).some((t) => t !== "browser") ||
          synthPrefill.keepsAgentlessLocation(l)),
    );
    applyPrefillChange(synthPrefill.reconcileLocations(check.value, locations.value));
  } catch (err: any) {
    // A 403 means the endpoint isn't available on this build; fall back to
    // empty silently for those, and only surface real failures.
    locations.value = [];
    synthPrefill.markUnconfirmed("locations");
    if (err?.response?.status !== 403) {
      toast({ variant: "error", message: t("synthetics.locations.fetchFailed") });
    }
  } finally {
    locationsLoading.value = false;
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
    ? (locations.value.find((l) => l.id === locationId)?.label ?? null)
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
    applyPrefillChange(synthPrefill.reconcileDestinations(check.value, destinations.value));
  } catch {
    destinations.value = [];
    synthPrefill.markUnconfirmed("destinations");
  }
}

/** A check missing from this org takes its drafts there with it. */
function forgetMissingCheck() {
  checkDraft.discard();
  if (props.editId) {
    deleteEditorDraftsFor({
      kind: "synthetic_check",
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

/** Resolves true once the check is in the form. */
async function loadForEdit(id: string): Promise<boolean> {
  isLoadingEdit.value = true;
  try {
    const org = store.state.selectedOrganization.identifier;
    const res = await syntheticsService.get(org, id, String(route.query.folder ?? ""));
    check.value = mapResponseToProtocolCheck(res.data as Record<string, unknown>);
    serverCheck = JSON.parse(JSON.stringify(check.value)) as ProtocolCheck;
    loadedFolder.value = check.value.folder;
    return true;
  } catch (err: any) {
    // If the check doesn't exist in this org (e.g. user switched orgs while editing),
    // redirect to the synthetics list with a message.
    if (err?.response?.status === 404) {
      leaveMissingCheck();
      return false;
    }
    // Surface it — a silent catch here leaves a blank form that saves a
    // fresh check over the existing one.
    console.error("[synthetics] failed to load check for edit", err);
    toast({ variant: "error", message: t("synthetics.newCheck.loadEditFailed") });
    return false;
  } finally {
    isLoadingEdit.value = false;
  }
}

const isDirty = ref(false);

const prefillView = synthPrefill.viewOf(check, locations);
provide(SYNTHETIC_PREFILL_VIEW, prefillView);
const { lgUp } = useBreakpoint();

function applyPrefillChange(next: ProtocolCheck | null) {
  if (next) check.value = next;
}

function onConfigureUpdate(val: BrowserCheck) {
  check.value = val as ProtocolCheck;
  isDirty.value = true;
}

const hostTarget = computed(() => ["tcp", "tls", "ssh"].includes(props.checkType));

const checkDraft = useEditorDraft<ProtocolCheck>({
  kind: "synthetic_check",
  entityLabel: () => t("common.editorDraft.entities.synthetic_check"),
  entityId: () => props.editId ?? null,
  newVariant: () => props.checkType,
  snapshot: () => check.value,
  apply: (data) => {
    check.value = data;
    isDirty.value = true;
  },
  base: () => serverCheck,
  redactBase: (base) =>
    redactCheckDraftSecrets(base as ProtocolCheck, "", { hostTarget: hostTarget.value }).data,
  hasChanges: () => isDirty.value,
  save: async () => {
    const result = await persistCheck();
    // The leave guard is still pending, so a deleted check lets that navigation go on instead of opening the list.
    if (result === "missing") forgetMissingCheck();
    return result !== "failed";
  },
  redact: (data) => redactCheckDraftSecrets(data, "", { hostTarget: hostTarget.value }),
  describeRedacted: (paths, data) =>
    describeCheckRedacted(paths, data, t, { urlLabel: t("common.editorDraft.urlField") }),
});

/** A changed secret the draft did not keep is flagged on its field until it is typed again. */
const reentryErrors = computed<Record<string, string>>(() =>
  Object.fromEntries(
    checkDraft
      .pendingReentries()
      .map((path) => [reentryValidationKey(path), t("common.editorDraft.reenterField")]),
  ),
);

// A template refusal is about the stored pick; a new pick clears it.
watch(
  () => check.value.template,
  () => {
    if (!validationErrors.value.template) return;
    const { template: _cleared, ...rest } = validationErrors.value;
    validationErrors.value = rest;
  },
);

onMounted(async () => {
  fetchFolders();
  fetchLocations();
  loadDestinations();

  if (props.editId) {
    if (await loadForEdit(props.editId)) await checkDraft.start();
    return;
  }
  const folderQuery = route.query.folder;
  if (typeof folderQuery === "string" && folderQuery) {
    check.value = { ...check.value, folder: folderQuery };
  }
  await checkDraft.start();
});

/** Saves without navigating; "missing" means the check is gone from this org. */
async function persistCheck(): Promise<"saved" | "missing" | "failed"> {
  if (checkDraft.pendingReentries().length) {
    toast({ variant: "error", message: t("common.editorDraft.reenterBeforeSave") });
    return "failed";
  }
  if (secretFieldErrors.value.url) {
    toast({ variant: "error", message: raw(secretFieldErrors.value.url) });
    return "failed";
  }
  secretRefusal.value = null;
  isSaving.value = true;
  const dismiss = toast({
    variant: "loading",
    message: t("synthetics.newCheck.saving"),
    timeout: 0,
  });
  // A refusal names the template sent; a pick made during the request is not the one refused.
  const submittedTemplate = check.value.template ?? null;
  // The payload drops the template without a destination; read now, the user can edit during the save.
  const sentNullTemplate = !check.value.notifications?.destinations?.length;
  try {
    const payload = {
      ...buildCreateProtocolCheckPayload(check.value),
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
      await saveMonitor.mutateAsync({ payload, folderId: check.value.folder });
      dismiss();
      toast({ variant: "success", message: t("synthetics.newCheck.saved") });
    }
    // With no destination the payload sent a null template, so the hidden name must not come back.
    if (sentNullTemplate && submittedTemplate && check.value.template === submittedTemplate) {
      check.value = { ...check.value, template: null };
    }
    isDirty.value = false;
    return "saved";
  } catch (err: any) {
    dismiss();
    if (err?.response?.status === 404) return "missing";
    const refusal = refusalFrom(err);
    if (refusal) {
      secretRefusal.value = refusal;
      return "failed";
    }
    const templateError = templateBindingError(err);
    if (templateError && (check.value.template ?? null) === submittedTemplate)
      validationErrors.value = { ...validationErrors.value, template: templateError };
    toast({
      variant: "error",
      message:
        err?.response?.data?.message ||
        err?.response?.data?.error ||
        t("synthetics.newCheck.saveFailed"),
    });
    console.error("[synthetics] save failed", loggableError(err));
    return "failed";
  } finally {
    isSaving.value = false;
    // The editor stays mounted, so its observer would keep the submitted write-only values.
    saveMonitor.reset();
  }
}

async function saveCheck() {
  const result = await persistCheck();
  if (result === "missing") {
    leaveMissingCheck();
    return;
  }
  if (result !== "saved") return;
  checkDraft.markSaved();
  router.push(backTo.value);
}
</script>

<template>
  <OPageLayout
    :title="raw(headerTitle)"
    :back="{
      label: synthPrefill.prefill ? t('synthetics.prefill.back') : t('synthetics.newCheck.back'),
      to: backTo,
      dataTest: 'synthetics-create-back-btn',
    }"
    bleed
  >
    <CreateBrowserTestSkeleton v-if="isLoadingEdit" :rows="10" />
    <template v-else>
      <SyntheticPrefillFrame :view="prefillView" :routes="prefillRoutes" :wide="lgUp">
        <div class="min-h-0 flex-1 overflow-y-auto">
          <CheckConfigure
            :check="check"
            :check-type="checkType"
            :locations="locations"
            :loading-locations="locationsLoading"
            :destinations="destinations"
            :folders="pickerFolders"
            :folders-loading="foldersLoading"
            :validation-errors="{ ...validationErrors, ...reentryErrors, ...secretFieldErrors }"
            :allow-private-locations="privateLocationsEnabled"
            class="w-full!"
            @refresh:destinations="loadDestinations(true)"
            @update:check="onConfigureUpdate"
            @new-location="openAgentSetup()"
            @add-agent="(id: string) => openAgentSetup(id)"
            @refresh-locations="fetchLocations"
          >
            <template #type-config>
              <component
                :is="typeConfigCards[checkType]"
                :check="check"
                v-bind="
                  checkType === 'http'
                    ? {
                        validationErrors: {
                          ...validationErrors,
                          ...reentryErrors,
                          ...secretFieldErrors,
                        },
                      }
                    : {}
                "
                @update:check="onConfigureUpdate"
              />
            </template>
            <template v-if="prefillView && prefillRoutes && !lgUp" #before-sections>
              <SyntheticPrefillBanner
                class="mb-4"
                :service="prefillView.service"
                :where="prefillView.where"
                :routes="prefillRoutes"
              />
            </template>
            <template v-if="prefillView && prefillRoutes && !lgUp" #after-sections>
              <AfterSavePanel :view="prefillView" :service-route="prefillRoutes.service" />
            </template>
          </CheckConfigure>
        </div>
      </SyntheticPrefillFrame>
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

      <!-- Sticky footer -->
      <div
        class="border-border-default bg-surface-base flex shrink-0 items-center gap-2 border-t px-3 py-2.5"
      >
        <span class="flex-1" aria-hidden="true" />
        <OButton
          variant="ghost"
          size="sm-action"
          data-test="synthetics-create-cancel-btn"
          @click="router.push(backTo)"
        >
          {{ t("common.cancel") }}
        </OButton>
        <OButton
          variant="primary"
          size="sm-action"
          :loading="isSaving"
          data-test="synthetics-create-save-btn"
          @click="saveCheck"
        >
          {{ t("synthetics.newCheck.saveAndExit") }}
        </OButton>
      </div>

      <!-- Private agent setup drawer; a freshly registered location appears via
           the locations card's Refresh button. -->
      <AgentSetupDrawer
        v-if="privateLocationsEnabled"
        v-model:open="showAgentSetup"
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
    </template>
    <EditorDraftDialogs :draft="checkDraft" />
  </OPageLayout>
</template>
