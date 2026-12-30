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

<template>
  <div class="h-full w-full">
    <OPageLayout
      v-if="loadFailed"
      class="h-full"
      bleed
      :title="t('alerts.downtimes.detailTitle')"
      icon="notifications-paused"
      :back="{ label: t('alerts.downtimes.title'), onClick: goBack, dataTest: 'add-downtime-back' }"
    >
      <OContent class="flex min-h-0 flex-1 flex-col gap-4 overflow-auto py-3">
        <div class="relative min-h-40" data-test="add-downtime-load-failed">
          <DowntimeLoadError
            :error="detailQuery.error.value"
            test-prefix="add-downtime"
            @retry="detailQuery.refetch()"
            @back="goBack"
          />
        </div>
      </OContent>
    </OPageLayout>

    <OForm
      v-else
      :form="form"
      v-slot="{ isSubmitting }"
      class="h-full w-full"
      data-test="add-downtime"
      @keydown.capture="blockEnterSubmit"
    >
      <OPageLayout bleed>
        <template #header>
          <OPageHeader
            class="border-border-default shrink-0 border-b"
            :back="{ label: folderLabel, onClick: goBack, dataTest: 'add-downtime-back' }"
            title-overflow="visible"
          >
            <template #title>
              <OFormInlineEdit
                name="name"
                :placeholder="t('alerts.downtimes.form.namePlaceholder')"
                :aria-label="t('alerts.downtimes.form.nameLabel')"
                :edit-hint="
                  autoName.isAuto.value
                    ? t('common.inlineEdit.autoHint')
                    : t('alerts.downtimes.form.renameHint')
                "
                :submit-on-enter="false"
                :inert="isLoadingRow || undefined"
                data-test="add-downtime-name"
                @update:model-value="autoName.markManual"
                @commit="autoName.onCommit"
                @cancel="autoName.onCommit"
              />
            </template>
            <template #title-trail>
              <span class="inline-flex shrink-0 items-center gap-2">
                <BetaBadge />
                <OTag
                  v-if="editStatus"
                  type="downtimeStatus"
                  :value="editStatus"
                  data-test="add-downtime-status"
                />
              </span>
            </template>
            <template #subtitle>
              <span
                class="flex min-w-0 items-center gap-1 leading-normal"
                :inert="isLoadingRow || undefined"
                data-test="add-downtime-subtitle"
              >
                <span class="whitespace-nowrap">
                  {{
                    t("alerts.downtimes.form.modeInFolder", {
                      mode: isEdit
                        ? t("alerts.downtimes.form.editMode")
                        : t("alerts.downtimes.form.newMode"),
                    })
                  }}
                </span>
                <InlineSelectFolderDropdown
                  v-if="!isEdit"
                  variant="inline"
                  type="downtimes"
                  :model-value="folderId"
                  data-test="add-downtime-folder"
                  @update:model-value="setFolder"
                />
                <span v-else class="text-text-body min-w-0 truncate font-medium">
                  {{ folderLabel }}
                </span>
              </span>
            </template>
            <template #actions>
              <div class="flex gap-2">
                <OButton
                  variant="outline"
                  size="sm-action"
                  :disabled="isSubmitting"
                  data-test="add-downtime-cancel"
                  @click="goBack"
                >
                  {{ t("alerts.downtimes.form.cancel") }}
                </OButton>
                <OButton
                  variant="primary"
                  size="sm-action"
                  type="submit"
                  :loading="isSubmitting || isLoadingRow"
                  :disabled="noFolder"
                  data-test="add-downtime-save"
                  @click="onSaveClick"
                >
                  {{ t("alerts.downtimes.form.save") }}
                </OButton>
              </div>
            </template>
          </OPageHeader>
        </template>

        <div v-if="noFolder" class="shrink-0 px-3 pt-2">
          <OBanner
            variant="warning"
            dense
            :content="t('alerts.downtimes.noFolder')"
            data-test="add-downtime-no-folder"
          />
        </div>

        <div v-if="staleMessage" class="shrink-0 px-3 pt-2">
          <OBanner
            variant="warning"
            dense
            inline-actions
            :content="staleMessage"
            data-test="add-downtime-stale-banner"
          >
            <template #actions>
              <OButton
                variant="outline"
                size="sm-action"
                :loading="detailQuery.isFetching.value"
                data-test="add-downtime-reload"
                @click="reloadRow"
              >
                {{ t("alerts.downtimes.form.reload") }}
              </OButton>
            </template>
          </OBanner>
        </div>

        <div v-if="editStatus === 'active'" class="shrink-0 px-3 pt-2">
          <OBanner
            variant="info"
            dense
            :content="t('alerts.downtimes.form.activeBanner')"
            data-test="add-downtime-active-banner"
          />
        </div>

        <div
          class="flex min-h-0 flex-1 max-lg:flex-col max-lg:overflow-y-auto"
          :inert="isLoadingRow || undefined"
          :aria-busy="isLoadingRow ? 'true' : undefined"
          data-test="add-downtime-form-body"
        >
          <div class="flex min-h-0 min-w-0 flex-[6.5] flex-col gap-2 py-2 max-lg:flex-none">
            <div class="bg-card-glass-bg border-border-default shrink-0 border-b px-3 py-2.5">
              <div
                class="flex flex-wrap items-center gap-x-3 gap-y-2 max-md:flex-col max-md:items-start"
              >
                <div class="rounded-default bg-theme-accent h-4 w-0.75 shrink-0 max-md:hidden" />
                <span class="text-compact font-semibold whitespace-nowrap">
                  {{ t("alerts.downtimes.form.appliesTo") }}
                </span>
                <OFormToggleGroup name="modules" type="multiple" data-test="add-downtime-modules">
                  <OToggleGroupItem
                    v-for="m in MODULE_ORDER"
                    :key="m"
                    :value="m"
                    size="sm"
                    :icon-left="moduleLocks[m].locked.value ? 'lock' : MODULE_ICONS[m]"
                    :disabled="moduleLocks[m].locked.value"
                    :focusable-unavailable="moduleLocks[m].locked.value"
                    :tooltip="
                      moduleLocks[m].locked.value ? moduleLocks[m].lockedReason.value : undefined
                    "
                    :data-test="`add-downtime-module-${m}`"
                  >
                    {{ t(MODULE_LABEL_KEYS[m]) }}
                  </OToggleGroupItem>
                </OFormToggleGroup>
              </div>
              <div
                v-if="groupScopeLines.length || groupLimitIsLost"
                class="text-text-secondary mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
                data-test="downtime-form-group-scope"
              >
                <span v-for="(line, i) in groupScopeLines" :key="i">{{ line }}</span>
                <span
                  v-if="groupLimitIsLost && !values.targets.alerts.ids_open"
                  class="text-input-error-text"
                  role="alert"
                  data-test="downtime-form-group-scope-error"
                >
                  {{ t("alerts.downtimes.validation.groupLimitLost") }}
                </span>
                <OButton
                  variant="ghost-primary"
                  size="xs"
                  :disabled="isSubmitting"
                  data-test="downtime-form-group-scope-clear"
                  @click="clearGroupScope"
                >
                  {{ t("alerts.downtimes.form.groupScopeClear") }}
                </OButton>
              </div>
            </div>

            <div class="bg-card-glass-bg mx-2 flex min-h-0 flex-1 flex-col max-lg:flex-none">
              <OToggleGroup
                :model-value="activeTab"
                class="shrink-0"
                data-test="add-downtime-tabs"
                @update:model-value="(v) => (activeTab = v as DowntimeTab)"
              >
                <OToggleGroupItem
                  v-for="tab in tabs"
                  :key="tab.key"
                  :value="tab.key"
                  size="sm"
                  :icon-left="tab.icon"
                  :data-test="`add-downtime-tab-${tab.key}`"
                >
                  {{ tab.label }}{{ tab.required ? " *" : "" }}
                </OToggleGroupItem>
              </OToggleGroup>

              <div class="flex-1 overflow-auto p-3 max-lg:flex-none max-lg:overflow-visible">
                <div
                  v-show="activeTab === 'targets'"
                  data-tab-pane="targets"
                  class="flex flex-col gap-3"
                >
                  <DowntimeConditionSection v-if="hasIdentityModule" :reset-token="resetToken" />
                  <p
                    v-if="values.modules.length === 0"
                    class="text-text-secondary text-sm"
                    data-test="add-downtime-no-module"
                  >
                    {{ t("alerts.downtimes.form.noModule") }}
                  </p>
                  <DowntimeTargetCard
                    v-for="m in chosenModules"
                    :key="m"
                    :module="m"
                    :match-count="matchCounts[m]"
                  />
                </div>

                <div
                  v-show="activeTab === 'schedule'"
                  ref="schedulePane"
                  data-tab-pane="schedule"
                  class="flex flex-col gap-5"
                >
                  <OBanner
                    v-if="scheduleNudged"
                    variant="info"
                    dense
                    :content="t('alerts.downtimes.form.checkSchedule')"
                    data-test="add-downtime-check-schedule"
                  />
                  <DowntimeScheduleFields :locked="scheduleLocked" />
                  <DowntimeNotifySection />
                </div>

                <div
                  v-show="activeTab === 'advanced'"
                  data-tab-pane="advanced"
                  class="flex flex-col gap-5"
                >
                  <!-- maxlength counts UTF-16 units: a stricter cap than the server's code points, only for astral characters. -->
                  <OFormTextarea
                    name="reason"
                    :label="t('alerts.downtimes.form.reason')"
                    :help-text="t('alerts.downtimes.form.reasonHelp')"
                    :rows="3"
                    :maxlength="MAX_REASON_LEN"
                    autogrow
                    data-test="add-downtime-reason"
                  />
                  <div class="flex flex-col gap-1">
                    <OFormCheckbox
                      name="show_banner"
                      :label="t('alerts.downtimes.banner.showBanner')"
                      data-test="add-downtime-show-banner"
                    />
                    <span class="text-text-secondary text-xs">
                      {{ t("alerts.downtimes.banner.showBannerCaption") }}
                    </span>
                  </div>
                  <div v-if="values.show_banner" class="flex flex-col gap-1">
                    <span class="text-text-label text-xs font-medium">
                      {{ t("alerts.downtimes.banner.preview") }}
                    </span>
                    <OBanner
                      variant="warning"
                      icon="warning"
                      dense
                      data-test="add-downtime-banner-preview"
                    >
                      {{
                        t("alerts.downtimes.banner.previewMessage", {
                          name: values.name || t("alerts.downtimes.form.namePlaceholder"),
                        })
                      }}
                      <template #meta>
                        <span class="text-xs font-medium whitespace-nowrap">
                          {{ countdownText(request.schedule.duration_secs, t) }}
                        </span>
                      </template>
                      <template v-if="bannerCounts.length" #footer>
                        <div class="flex flex-wrap gap-1">
                          <OTag
                            v-for="c in bannerCounts"
                            :key="c.module"
                            type="downtimeTarget"
                            :value="c.module"
                            :label="countChipLabel(c, t)"
                          />
                        </div>
                      </template>
                    </OBanner>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div
            class="border-border-default flex min-h-0 min-w-0 flex-[3.5] flex-col gap-2 overflow-hidden border-s py-2 max-lg:h-auto max-lg:flex-none max-lg:border-s-0 max-lg:border-t"
          >
            <div class="bg-card-glass-bg flex min-h-0 flex-1 flex-col overflow-hidden">
              <div
                class="border-border-default flex shrink-0 items-center border-b px-3 py-2.5 select-none"
              >
                <span class="text-sm font-medium">{{ t("alerts.downtimes.preview.title") }}</span>
              </div>
              <div class="min-h-0 flex-1 overflow-auto">
                <p
                  v-if="conditionIncomplete"
                  class="text-text-secondary px-3 pt-2 text-xs"
                  data-test="add-downtime-preview-incomplete"
                >
                  {{ t("alerts.downtimes.preview.finishCondition") }}
                </p>
                <DowntimePreviewPane
                  :modules="values.modules"
                  :preview="previewQuery.data.value ?? null"
                  :loading="previewQuery.isFetching.value"
                  :error="previewQuery.isError.value"
                />
              </div>
            </div>
            <div class="bg-card-glass-bg flex min-h-0 flex-1 flex-col overflow-hidden">
              <div
                class="border-border-default flex shrink-0 items-center border-b px-3 py-2.5 select-none"
              >
                <span class="text-sm font-medium">
                  {{ t("alerts.downtimes.summaryPane.title") }}
                </span>
              </div>
              <div class="min-h-0 flex-1 overflow-auto">
                <DowntimeSummary
                  :request="request"
                  :folder-label="folderLabel"
                  :folder-name="targetFolderName"
                  :value-label="valueLabel"
                  :large-modules="largeModules"
                />
              </div>
            </div>
          </div>
        </div>
      </OPageLayout>

      <ODialog
        v-model:open="muteAllOpen"
        size="sm"
        :title="muteAllTitle"
        :primary-button-label="t('alerts.downtimes.muteAllDialog.confirm')"
        primary-button-variant="destructive"
        :primary-button-loading="saveMutation.isPending.value"
        :secondary-button-label="t('alerts.downtimes.muteAllDialog.cancel')"
        initial-focus="secondary"
        data-test="add-downtime-mute-all-dialog"
        @click:primary="confirmMuteAll"
        @click:secondary="muteAllOpen = false"
      >
        <div class="flex flex-col gap-3 text-sm">
          <p class="text-text-body">{{ t("alerts.downtimes.muteAllDialog.intro") }}</p>
          <ul class="text-text-body flex list-disc flex-col gap-1 ps-5">
            <li
              v-for="m in muteAllModules"
              :key="m"
              :data-test="`add-downtime-mute-all-module-${m}`"
            >
              <span class="font-medium">{{ t(MUTE_ALL_EVERY_KEYS[m]) }}</span>
              <span v-if="matchedText(m)" class="text-text-secondary">
                · {{ t("alerts.downtimes.muteAllDialog.matchedNow", { matched: matchedText(m) }) }}
              </span>
            </li>
          </ul>
          <p v-if="pendingWindow" class="text-text-body" data-test="add-downtime-mute-all-window">
            {{ t("alerts.downtimes.muteAllDialog.window", { window: pendingWindow }) }}
          </p>
          <p class="text-text-secondary text-xs">{{ t("alerts.downtimes.muteAllDialog.outro") }}</p>
        </div>
      </ODialog>
    </OForm>
    <!-- Outside both states: the leave guard stays armed when the row disappears under a dirty form. -->
    <EditorDraftDialogs :draft="downtimeDraft" />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useActiveFolderContext } from "@/composables/contextProviders/activeFolder";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import { useOrgId } from "@/composables/query";
import { useAutoName } from "@/composables/useAutoName";
import { useDowntimeItems, useTargetModuleLocks } from "@/composables/downtimes/useDowntimeItems";
import { useDefaultDowntimeFolder } from "@/composables/downtimes/useDefaultDowntimeFolder";
import { useDowntimeValueLabels } from "@/composables/downtimes/useDowntimeValueLabels";
import { foldersQuery, optionalFoldersQuery } from "@/services/common.queries";
import {
  downtimeDetailQuery,
  downtimePreviewQuery,
  saveDowntimeMutation,
} from "@/services/downtimes.queries";
import type {
  AlertGroupRef,
  DowntimeDetail,
  DowntimeStatus,
  PreviewRequest,
  TargetModule,
} from "@/services/downtimes";
import { useOForm } from "@/lib/forms/Form/useOForm";
import { scrollToFirstError } from "@/lib/forms/Form/scrollToFirstError";
import { useToast } from "@/lib/feedback/Toast/useToast";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import { conditionError } from "@/utils/downtimes/conditionRules";
import { scheduleWithBounds } from "@/utils/downtimes/schedule";
import {
  applyPrefill,
  buildCondition,
  buildDowntimeAutoName,
  buildDowntimeRequest,
  buildTargets,
  defaultDowntimeValues,
  downtimeToFormValues,
  groupLimitLost,
  hasIdentity,
  keptAlertGroups,
  keptEndOnClear,
  movePastWindow,
  unnarrowedModules,
  type DowntimeFormValues,
} from "@/utils/downtimes/downtimeForm";
import {
  MODULE_ICONS,
  MODULE_LABEL_KEYS,
  MODULE_ORDER,
  type FolderNameFn,
} from "@/utils/downtimes/targetSummary";
import { MAX_REASON_LEN, makeAddDowntimeSchema, tabForPath } from "./AddDowntime.schema";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInlineEdit from "@/lib/forms/InlineEdit/OFormInlineEdit.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import OFormCheckbox from "@/lib/forms/Checkbox/OFormCheckbox.vue";
import { countChipLabel, countdownText } from "@/utils/downtimes/banner";
import OFormToggleGroup from "@/lib/core/ToggleGroup/OFormToggleGroup.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OPageHeader from "@/lib/core/PageHeader/OPageHeader.vue";
import OContent from "@/lib/core/Content/OContent.vue";
import DowntimeLoadError from "./DowntimeLoadError.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import BetaBadge from "@/components/common/BetaBadge.vue";
import InlineSelectFolderDropdown from "@/components/common/sidebar/InlineSelectFolderDropdown.vue";
import DowntimeConditionSection from "./DowntimeConditionSection.vue";
import DowntimeTargetCard from "./DowntimeTargetCard.vue";
import DowntimeScheduleFields from "./DowntimeScheduleFields.vue";
import DowntimeNotifySection from "./DowntimeNotifySection.vue";
import DowntimePreviewPane from "./DowntimePreviewPane.vue";
import DowntimeSummary from "./DowntimeSummary.vue";
import { useViewerTimezone } from "@/composables/downtimes/useViewerTimezone";
import { firstWindowStart } from "@/utils/downtimes/listOrder";
import { groupRefLabels } from "@/utils/alerts/ackState";
import { serverNowMs } from "@/composables/useAnnouncementBanners";
import { useEditorDraft } from "@/composables/useEditorDraft";
import EditorDraftDialogs from "@/components/common/drafts/EditorDraftDialogs.vue";

type DowntimeTab = "targets" | "schedule" | "advanced";

const PREVIEW_DEBOUNCE_MS = 300;

const { t } = useI18nTyped();
const route = useRoute();
const router = useRouter();
const orgId = useOrgId();
const { toast } = useToast();

const editId = computed(() => (route.name === "editDowntime" ? String(route.params.id ?? "") : ""));
const duplicateId = computed(() => String(route.query.duplicate ?? ""));
const isEdit = computed(() => !!editId.value);
const sourceId = computed(() => editId.value || duplicateId.value);
const sourceFolder = String(route.query.folder ?? "") || undefined;

const queryList = (value: unknown): string[] =>
  (Array.isArray(value) ? value : String(value ?? "").split(","))
    .map((v) => String(v ?? "").trim())
    .filter(Boolean);

// The app's chosen zone, like every other downtime view, else the browser's.
const viewerZone = useViewerTimezone();
const moduleLocks = useTargetModuleLocks();
const prefillModule = MODULE_ORDER.find(
  (m) => m === route.query.module && !moduleLocks[m].locked.value,
);

// A new downtime without a folder in the URL is filed where the user may create one.
const folderDefault = useDefaultDowntimeFolder();
const explicitFolder = String(route.query.folder_id ?? "");

const initialValues = (): DowntimeFormValues => {
  const base = defaultDowntimeValues(Date.now(), viewerZone.value);
  const folderId = explicitFolder || folderDefault.folderId.value || "";
  return applyPrefill(
    { ...base, folder_id: folderId },
    {
      module: prefillModule,
      ids: queryList(route.query.ids),
      folderIds: queryList(route.query.folder_ids),
      folderId,
    },
  );
};

// ── Lists the page reads ────────────────────────────────────────────────────
const downtimeFolders = useQuery(() =>
  Object.assign(foldersQuery(orgId.value, "downtimes"), { enabled: !!orgId.value }),
);
const alertFolders = useQuery(() =>
  Object.assign(optionalFoldersQuery(orgId.value, "alerts"), { enabled: !!orgId.value }),
);
const syntheticFolders = useQuery(() =>
  Object.assign(optionalFoldersQuery(orgId.value, "synthetics"), {
    enabled: !!orgId.value && !moduleLocks.synthetics.locked.value,
  }),
);
const detailQuery = useQuery(() =>
  Object.assign(downtimeDetailQuery(orgId.value, sourceId.value, sourceFolder), {
    enabled: !!orgId.value && !!sourceId.value,
  }),
);

// Pending only until the first answer or error, so a later refetch never locks a loaded form.
const isLoadingRow = computed(
  () => !!orgId.value && !!sourceId.value && detailQuery.isPending.value,
);

// ── The form ────────────────────────────────────────────────────────────────
const saveMutation = useMutation(() => saveDowntimeMutation(orgId.value));

const initial = initialValues();
// The item lists feed the schema, which the form needs, so they follow the modules through a ref.
const listedModules = ref<TargetModule[]>([...initial.modules]);
const listed = (m: TargetModule) => () => listedModules.value.includes(m);

const itemsByModule = {
  alerts: useDowntimeItems("alerts", listed("alerts")),
  anomaly_detections: useDowntimeItems("anomaly_detections", listed("anomaly_detections")),
  synthetics: useDowntimeItems("synthetics", listed("synthetics")),
  slos: useDowntimeItems("slos", listed("slos")),
} as const;

const itemFolder = (module: TargetModule, id: string) =>
  itemsByModule[module].items.value.find((item) => item.id === id)?.folderId;
const itemName = (module: TargetModule, id: string) =>
  itemsByModule[module].items.value.find((item) => item.id === id)?.name;

const schema = makeAddDowntimeSchema(t, { itemFolder });

const MUTE_ALL_EVERY_KEYS = {
  alerts: "alerts.downtimes.muteAllDialog.every.alerts",
  anomaly_detections: "alerts.downtimes.muteAllDialog.every.anomaly_detections",
  synthetics: "alerts.downtimes.muteAllDialog.every.synthetics",
  slos: "alerts.downtimes.muteAllDialog.every.slos",
} as const satisfies Record<TargetModule, I18nKey>;

const MUTE_ALL_TITLE_KEYS = {
  alerts: "alerts.downtimes.muteAllDialog.titleOne.alerts",
  anomaly_detections: "alerts.downtimes.muteAllDialog.titleOne.anomaly_detections",
  synthetics: "alerts.downtimes.muteAllDialog.titleOne.synthetics",
  slos: "alerts.downtimes.muteAllDialog.titleOne.slos",
} as const satisfies Record<TargetModule, I18nKey>;

const MATCHED_KEYS = {
  alerts: "alerts.downtimes.matched.alerts",
  anomaly_detections: "alerts.downtimes.matched.anomalies",
  synthetics: "alerts.downtimes.matched.synthetics",
  slos: "alerts.downtimes.matched.slos",
} as const satisfies Record<TargetModule, I18nKey>;

const staleMessage = ref<I18nText | null>(null);
// Set while the leave dialog's Save runs, so a successful save does not navigate itself.
let leaveSave: { saved: boolean } | null = null;

const save = async (submitted: DowntimeFormValues) => {
  const body = buildDowntimeRequest(submitted);
  try {
    await saveMutation.mutateAsync({ id: editId.value || undefined, body });
    folderDefault.remember(body.folder_id);
    toast({
      variant: "success",
      message: isEdit.value
        ? t("toastMessages.downtimes.updated")
        : t("toastMessages.downtimes.created"),
    });
    if (leaveSave) {
      leaveSave.saved = true;
      return;
    }
    downtimeDraft.markSaved();
    await router.push({
      name: "downtimes",
      query: { org_identifier: orgId.value, folder: body.folder_id },
    });
  } catch (err: any) {
    // An edit of a row that moved since it loaded keeps the user's changes and offers a reload.
    if (isEdit.value && err?.response?.status === 409) {
      staleMessage.value =
        raw(err?.response?.data?.message) || t("alerts.downtimes.form.changedMeanwhile");
      return;
    }
    toast({
      variant: "error",
      message: raw(err?.response?.data?.message) || t("toastMessages.downtimes.saveFailed"),
    });
  }
};

// A module with nothing narrowing it mutes the whole module, so Save asks first.
const muteAllOpen = ref(false);
const pendingSave = ref<DowntimeFormValues | null>(null);
const muteAllModules = computed(() =>
  pendingSave.value ? unnarrowedModules(pendingSave.value) : [],
);

const muteAllTitle = computed<I18nText>(() => {
  const [only, ...rest] = muteAllModules.value;
  return only && rest.length === 0
    ? t(MUTE_ALL_TITLE_KEYS[only])
    : t("alerts.downtimes.muteAllDialog.title");
});

const pendingWindow = computed<I18nText | null>(() =>
  pendingSave.value
    ? scheduleWithBounds(buildDowntimeRequest(pendingSave.value).schedule, t)
    : null,
);

const onSubmit = async (submitted: DowntimeFormValues) => {
  if (isLoadingRow.value) return;
  if (unnarrowedModules(submitted).length > 0) {
    pendingSave.value = submitted;
    muteAllOpen.value = true;
    return;
  }
  await save(submitted);
};

const confirmMuteAll = async () => {
  const submitted = pendingSave.value;
  if (!submitted) return;
  await save(submitted);
  muteAllOpen.value = false;
};

watch(muteAllOpen, (open) => {
  if (!open) pendingSave.value = null;
});

// Inputs whose Enter would submit the form implicitly; a textarea keeps Enter for its newline.
const NON_TEXT_INPUTS = new Set([
  "button",
  "submit",
  "reset",
  "checkbox",
  "radio",
  "file",
  "image",
]);

// Only the Save button saves; the name field and pickers still see the Enter they handle.
const blockEnterSubmit = (event: KeyboardEvent) => {
  if (event.key !== "Enter") return;
  const target = event.target;
  if (target instanceof HTMLInputElement && !NON_TEXT_INPUTS.has(target.type)) {
    event.preventDefault();
  }
};

const form = useOForm<DowntimeFormValues>({
  defaultValues: initial,
  schema,
  onSubmit,
});

const values = form.useStore((s) => s.values);
watch(
  () => values.value.modules,
  (modules) => (listedModules.value = [...modules]),
);
// The org config can land after mount; a new downtime then drops a module its license locks.
watch(
  () => MODULE_ORDER.filter((m) => moduleLocks[m].locked.value),
  (locked) => {
    if (isEdit.value || !locked.length) return;
    const kept = values.value.modules.filter((m) => !locked.includes(m));
    if (kept.length !== values.value.modules.length) form.setFieldValue("modules", kept);
  },
  { immediate: true },
);
const folderId = computed(() => values.value.folder_id);
useActiveFolderContext("downtimes", () => folderId.value);
const setFolder = (value: string) => form.setFieldValue("folder_id", value || "default");

// The folder list can answer after mount; follow it until the user or a loaded row sets one.
watch(folderDefault.folderId, (next, prev) => {
  if (explicitFolder || sourceId.value || folderId.value !== (prev ?? "")) return;
  form.setFieldValue("folder_id", next ?? "");
});

// The permitted folder list answered empty, so a new downtime has nowhere to be filed.
const noFolder = computed(() => !isEdit.value && folderDefault.folderId.value === null);

// Edit and Duplicate load the saved row once; the condition builder follows the form value.
const resetToken = ref(0);
const loadedFrom = ref("");
const loadRow = (row: DowntimeDetail) => {
  loadedFrom.value = sourceId.value;
  let loaded = downtimeToFormValues(row, isEdit.value ? "edit" : "duplicate");
  if (!isEdit.value) {
    loaded.name = t("alerts.downtimes.copyOf", { name: row.name });
    // A duplicate is a new row, so it carries no version to check.
    loaded.version = undefined;
    // A copy that ends at once mutes nothing, so a past one-time window moves to the next hour.
    loaded = movePastWindow(loaded, serverNowMs());
  }
  form.reset(loaded);
  resetToken.value += 1;
};
watch(
  () => detailQuery.data.value,
  (row) => {
    if (!row || loadedFrom.value === sourceId.value) return;
    loadRow(row);
  },
  { immediate: true },
);

// Reload replaces the form with the stored row, so the next save starts from its version.
const reloadRow = async () => {
  const { data } = await detailQuery.refetch();
  if (!data) return;
  staleMessage.value = null;
  loadRow(data);
};

// Preview and resources are checked against the folder, so neither runs on a guessed one.
const folderSettled = computed(() =>
  sourceId.value
    ? loadedFrom.value === sourceId.value
    : !!explicitFolder || folderDefault.ready.value,
);

// After the first window started, the server refuses a schedule change, so the controls lock.
const scheduleLocked = computed(() => {
  const row = isEdit.value ? detailQuery.data.value : null;
  return !!row && firstWindowStart(row.schedule) <= serverNowMs() * 1000;
});

const editStatus = computed<DowntimeStatus | null>(() =>
  isEdit.value ? (detailQuery.data.value?.status ?? null) : null,
);

// ── Names ───────────────────────────────────────────────────────────────────
const folderNameIn = (list: { folderId: string; name: string }[] | undefined, id: string) =>
  list?.find((f) => f.folderId === id)?.name;

const folderLabel = computed<I18nText>(() =>
  raw(folderNameIn(downtimeFolders.data.value, folderId.value) ?? folderId.value),
);

const targetFolderName: FolderNameFn = (module, id) =>
  folderNameIn(
    module === "synthetics"
      ? syntheticFolders.data.value?.folders
      : alertFolders.data.value?.folders,
    id,
  );

const valueLabel = useDowntimeValueLabels(
  orgId,
  computed(() => values.value.folder_id || undefined),
  () => buildCondition(values.value),
);

const autoName = useAutoName({
  suggestion: computed(() =>
    buildDowntimeAutoName(values.value, t, itemName, targetFolderName, undefined, valueLabel.value),
  ),
  currentValue: () => String(values.value.name ?? ""),
  apply: (name: string) => form.setFieldValue("name", name),
  enabled: () => !isEdit.value && !duplicateId.value,
});

// ── Group scope of a loaded mute ────────────────────────────────────────────
// Built from what Save sends, so the note never describes a scope that will not be saved.
const groupScopeLines = computed<I18nText[]>(() => {
  const byAlert = new Map<string, AlertGroupRef[]>();
  for (const g of keptAlertGroups(values.value)) {
    byAlert.set(g.alert_id, [...(byAlert.get(g.alert_id) ?? []), g]);
  }
  const lines: I18nText[] = [];
  for (const [alertId, groups] of byAlert) {
    const alert = itemName("alerts", alertId) ?? alertId;
    const labels = groups
      .map(groupRefLabels)
      .filter((l): l is string => !!l)
      .join("; ");
    lines.push(
      labels
        ? t(
            "alerts.downtimes.form.groupScope",
            { count: groups.length, alert, labels },
            groups.length,
          )
        : t(
            "alerts.downtimes.form.groupScopeNoLabels",
            { count: groups.length, alert },
            groups.length,
          ),
    );
  }
  const end = keptEndOnClear(values.value);
  if (end) {
    lines.push(
      end.group_key
        ? t("alerts.downtimes.form.groupScopeEndsOnGroupClear")
        : t("alerts.downtimes.form.groupScopeEndsOnAlertClear"),
    );
  }
  return lines;
});

// Save refuses a lost group limit; the note keeps "Mute all groups" and the reason on screen.
const groupLimitIsLost = computed(() => groupLimitLost(values.value));

// Widening a mute is an explicit act: both fields go out as null on the next save.
const clearGroupScope = () => {
  form.setFieldValue("alert_groups", null);
  form.setFieldValue("end_on_clear", null);
};

// ── Modules and tabs ────────────────────────────────────────────────────────
const chosenModules = computed(() => MODULE_ORDER.filter((m) => values.value.modules.includes(m)));
const hasIdentityModule = computed(() => chosenModules.value.some(hasIdentity));

const activeTab = ref<DowntimeTab>("targets");
const tabs = computed<{ key: DowntimeTab; label: I18nText; icon: IconName; required: boolean }[]>(
  () => [
    { key: "targets", label: t("alerts.downtimes.form.tabTargets"), icon: "tune", required: true },
    {
      key: "schedule",
      label: t("alerts.downtimes.form.tabSchedule"),
      icon: "schedule",
      required: true,
    },
    {
      key: "advanced",
      label: t("alerts.downtimes.form.tabAdvanced"),
      icon: "settings",
      required: false,
    },
  ],
);

// A new downtime is not saved on a schedule the user never looked at, so the first Save shows it.
const scheduleSeen = ref(isEdit.value);
const scheduleNudged = ref(false);
const schedulePane = ref<HTMLElement | null>(null);
watch(activeTab, (tab) => {
  if (tab === "schedule") scheduleSeen.value = true;
});

const showSchedule = () => {
  activeTab.value = "schedule";
  scheduleNudged.value = true;
  void nextTick(() => schedulePane.value?.scrollIntoView?.({ block: "start" }));
};

// A failed submit opens the tab that owns the first error, then brings it into view; false stops the save to show the schedule.
const prepareSave = (): boolean => {
  const result = schema.safeParse(form.state.values);
  if (result.success) {
    if (scheduleSeen.value) return true;
    showSchedule();
    return false;
  }
  activeTab.value = tabForPath((result.error.issues[0]?.path ?? []) as (string | number)[]);
  void nextTick(() => scrollToFirstError());
  return true;
};

const onSaveClick = (event: MouseEvent) => {
  if (!prepareSave()) event.preventDefault();
};

// ── Preview ─────────────────────────────────────────────────────────────────
const previewBody = ref<PreviewRequest | null>(null);
let previewTimer: ReturnType<typeof setTimeout> | undefined;

// A half-typed row, or an open block with no condition yet, keeps the last preview instead of blanking it.
const conditionIncomplete = computed(() => {
  const open = values.value.condition_open && values.value.modules.some(hasIdentity);
  return open && conditionError(buildCondition(values.value) ?? null) !== null;
});

const previewInput = computed((): PreviewRequest | null => {
  const targets = buildTargets(values.value);
  if (targets.length === 0) return null;
  const condition = buildCondition(values.value);
  return condition ? { condition, targets } : { targets };
});

watch(
  () => JSON.stringify(previewInput.value),
  () => {
    clearTimeout(previewTimer);
    if (conditionIncomplete.value) return;
    previewTimer = setTimeout(() => {
      previewBody.value = previewInput.value;
    }, PREVIEW_DEBOUNCE_MS);
  },
  { immediate: true },
);

const previewQuery = useQuery(() =>
  Object.assign(
    downtimePreviewQuery(orgId.value, previewBody.value ?? { targets: [] }, folderId.value),
    { enabled: !!orgId.value && !!previewBody.value && folderSettled.value },
  ),
);

const matchCounts = computed<Record<TargetModule, number | null>>(() => {
  const p = previewQuery.data.value;
  return {
    alerts: p ? p.alerts_total : null,
    anomaly_detections: p ? p.anomalies_total : null,
    synthetics: p ? p.synthetics_total : null,
    slos: p ? p.slos_total : null,
  };
});

const largeModules = computed(() =>
  chosenModules.value.filter((m) => {
    const matched = matchCounts.value[m];
    const all = itemsByModule[m].items.value.length;
    return matched !== null && all > 0 && matched * 2 > all;
  }),
);

// Before the preview answers, an unnarrowed module matches its whole list.
const matchedText = (m: TargetModule): I18nText | null => {
  const listed = itemsByModule[m].query.isSuccess.value
    ? itemsByModule[m].items.value.length
    : null;
  const count = matchCounts.value[m] ?? listed;
  return count === null ? null : t(MATCHED_KEYS[m], { count }, count);
};

const bannerCounts = computed(() =>
  chosenModules.value
    .map((module) => ({ module, count: matchCounts.value[module] ?? 0 }))
    .filter((c) => c.count > 0),
);

const request = computed(() => buildDowntimeRequest(values.value));

// The stored settings only: status and match counts move on their own and must not read as a server edit.
const storedDowntime = (row: DowntimeDetail | undefined) =>
  row
    ? {
        name: row.name,
        folder_id: row.folder_id,
        reason: row.reason ?? "",
        condition: row.condition ?? null,
        targets: row.targets,
        schedule: row.schedule,
        show_banner: row.show_banner,
        notifications: row.notifications ?? null,
        version: row.version ?? null,
      }
    : null;

const sourceGone = computed(() => {
  const err = detailQuery.error.value as { status?: number; response?: { status?: number } } | null;
  return err?.status === 404 || err?.response?.status === 404;
});

const detailMissing = computed(() => isEdit.value && sourceGone.value);

// No form without the source row: an edit would save over it blind, a duplicate would copy nothing.
const loadFailed = computed(
  () =>
    !!sourceId.value &&
    detailQuery.isError.value &&
    (!detailQuery.data.value || detailMissing.value),
);

const downtimeDraft = useEditorDraft<DowntimeFormValues>({
  kind: "downtime",
  entityLabel: () => t("common.editorDraft.entities.downtime"),
  entityId: () => editId.value || null,
  newVariant: () => (duplicateId.value ? `clone:${duplicateId.value}` : null),
  snapshot: () => ({ ...values.value }),
  apply: (data) => {
    // The loaded version is kept, so saving the draft replaces a newer server row as the restore dialog warns.
    // A draft saved before groups existed has no such keys; it keeps the loaded scope instead of widening it.
    const scope = {
      alert_groups: values.value.alert_groups,
      end_on_clear: values.value.end_on_clear,
    };
    form.reset({ ...scope, ...data, version: values.value.version });
    resetToken.value += 1;
  },
  base: () => (isEdit.value ? storedDowntime(detailQuery.data.value) : undefined),
  save: async () => {
    if (!prepareSave()) return false;
    const run = { saved: false };
    leaveSave = run;
    try {
      await form.handleSubmit();
    } finally {
      leaveSave = null;
    }
    return run.saved;
  },
});

// Edit and Duplicate start once their row is in the form; a missing row starts so its draft is dropped.
const draftReady = computed(
  () => !sourceId.value || loadedFrom.value === sourceId.value || detailMissing.value,
);
let draftStarted = false;
const startDraft = () => {
  if (draftStarted || !draftReady.value) return;
  draftStarted = true;
  void downtimeDraft.start();
};
onMounted(startDraft);
watch(draftReady, startDraft);

// ── Navigation ──────────────────────────────────────────────────────────────
const goBack = () =>
  router.push({
    name: "downtimes",
    query: {
      org_identifier: orgId.value,
      folder: (loadFailed.value && sourceFolder) || folderId.value,
    },
  });
</script>
