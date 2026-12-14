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
  <div class="step-advanced w-full">
    <!-- DESCENDANT step (Rule ③): the AddAlert orchestrator owns the ONE <OForm>
         and provides FORM_CONTEXT_KEY. The OForm* fields below inject that form
         and bind by nested `name=` (template, context_attributes[i].*,
         description, row_template, row_template_type); the composed schema in
         AddAlert.schema.ts validates on save. -->
    <div>
      <div
        :class="[
          'step-content',
          sectionTargets ? '' : 'rounded-default bg-surface-overlay border-border-default border',
        ]"
      >
        <!-- Section header -->
        <div
          v-if="!sectionTargets"
          class="section-header border-border-default flex items-center border-b px-3 py-2.5"
        >
          <div
            class="section-header-accent rounded-default bg-theme-accent me-2 h-4 w-0.75 shrink-0"
          />
          <span class="section-header-title text-compact text-text-heading font-semibold">{{
            t("alerts.additional_settings")
          }}</span>
        </div>

        <div :class="['flex flex-col gap-4', sectionTargets ? '' : 'px-3 py-3']">
          <Teleport
            :to="sectionTargets?.advancedMessage"
            :disabled="!sectionTargets?.advancedMessage"
            ><div
              v-if="tierShows('template') || tierShows('rowTemplate') || tierShows('variables')"
              class="flex flex-col"
            >
              <AlertTierPlace id="template">
                <OSettingRow
                  v-if="tierShows('template')"
                  :label="t('alerts.plain.messageTemplate')"
                  fill
                  ><template #description
                    >{{ t("alerts.sections.rows.templateHelp") }}
                    <OButton
                      variant="link"
                      size="xs"
                      data-test="advanced-template-info-btn"
                      @click="openHelp('template')"
                      >{{ t("alerts.alertSettings.helpLearnMore") }}</OButton
                    ></template
                  >
                  <div class="flex items-center gap-2">
                    <OFormSelect
                      name="template"
                      :aria-label="t('alerts.template')"
                      :options="formattedTemplates"
                      clearable
                      :placeholder="t('alerts.advanced.selectTemplate')"
                      class="w-75!"
                      data-test="advanced-template-override-select"
                    >
                      <template #empty>{{ t("alerts.advanced.noTemplatesAvailable") }}</template>
                    </OFormSelect>
                  </div>
                  <template #actions
                    ><OButton
                      variant="ghost"
                      size="icon-circle-sm"
                      :title="t('alerts.advanced.refreshTemplates')"
                      data-test="advanced-template-refresh-btn"
                      @click="$emit('refresh:templates')"
                    >
                      <OIcon name="refresh" size="sm" /> </OButton></template
                ></OSettingRow>
              </AlertTierPlace>

              <AlertTierPlace id="rowTemplate">
                <OSettingRow
                  v-if="tierShows('rowTemplate')"
                  :label="t('alerts.plain.rowTemplate')"
                  fill
                  ><template #description
                    >{{ t("alerts.sections.rows.rowTemplate") }}
                    <OButton
                      variant="link"
                      size="xs"
                      data-test="add-alert-row-input-info-btn"
                      @click="openHelp('rowTemplate')"
                      >{{ t("alerts.alertSettings.helpLearnMore") }}</OButton
                    ></template
                  >
                  <div class="flex flex-col gap-1">
                    <div class="flex flex-col items-start gap-2">
                      <OFormToggleGroup
                        data-test="add-alert-row-template-type-toggle"
                        name="row_template_type"
                        :aria-label="t('alerts.form.rowTemplateType')"
                      >
                        <OToggleGroupItem value="String" size="sm">
                          <template #icon-left><OIcon name="title" size="sm" /></template>
                          {{ t("alerts.advanced.templateTypeString") }}
                        </OToggleGroupItem>
                        <OToggleGroupItem value="Json" size="sm">
                          <template #icon-left><OIcon name="data-object" size="sm" /></template>
                          {{ t("alerts.advanced.templateTypeJson") }}
                        </OToggleGroupItem>
                      </OFormToggleGroup>
                      <OFormTextarea
                        :aria-label="t('alerts.row')"
                        data-test="add-alert-row-input-textarea"
                        @focusin="revealFocused"
                        name="row_template"
                        :placeholder="rowTemplatePlaceholder"
                        autogrow
                        class="w-full min-w-0"
                      />
                    </div>
                    <span
                      v-if="isForecastMode"
                      class="text-text-secondary mt-1 block text-xs"
                      data-test="add-alert-row-forecast-hint"
                      >{{ t("alerts.forecast.rowTemplateHint") }}</span
                    >
                  </div></OSettingRow
                >
              </AlertTierPlace>

              <AlertTierPlace id="variables">
                <OSettingRow v-if="tierShows('variables')" :label="t('alerts.plain.variables')" fill
                  ><template #description
                    >{{ t("alerts.sections.rows.variablesHelp") }}
                    <OButton
                      variant="link"
                      size="xs"
                      data-test="advanced-variables-info-btn"
                      @click="openHelp('variables')"
                      >{{ t("alerts.alertSettings.helpLearnMore") }}</OButton
                    ></template
                  >
                  <div class="flex items-start gap-2 max-md:w-full">
                    <div class="flex flex-col items-start gap-1 max-md:w-full max-md:items-stretch">
                      <template v-if="lastVariableIndex < 0">
                        <OButton
                          data-test="alert-variables-add-btn"
                          variant="outline"
                          size="sm"
                          @click="addVariable"
                        >
                          <span>{{ t("alerts.plain.addVariable") }}</span>
                        </OButton>
                      </template>
                      <template v-else>
                        <!-- Rule ①: repeatable key/value rows are FORM-OWNED. Each row's
                 fields bind by INDEX-based `name=` (`context_attributes[i].*`),
                 so the v-for `:key` MUST be the array INDEX — a stable-id/uuid
                 `:key` would leave surviving rows bound to their OLD index after a
                 mid-list delete (inputs shift/blank while data stays correct).
                 Proven by the delete test in Advanced.spec.ts. -->
                        <template v-for="(variable, index) in variableRows" :key="index">
                          <div
                            v-if="!isLibraryAttribute(variable.key)"
                            class="mb-2 flex min-w-0 items-center gap-2"
                            :data-test="`alert-variables-${index + 1}`"
                          >
                            <OFormInput
                              :aria-label="t('common.name')"
                              data-test="alert-variables-key-input"
                              :name="`context_attributes[${index}].key`"
                              :placeholder="t('common.name')"
                              class="min-w-35 max-md:min-w-0 max-md:flex-1"
                            />
                            <OFormInput
                              :aria-label="t('common.value')"
                              data-test="alert-variables-value-input"
                              :name="`context_attributes[${index}].value`"
                              :placeholder="t('common.value')"
                              class="min-w-50 max-md:min-w-0 max-md:flex-1"
                            />
                            <OButton
                              data-test="alert-variables-delete-variable-btn"
                              variant="ghost"
                              size="icon-circle-sm"
                              :aria-label="t('common.delete')"
                              @click="removeVariable(index)"
                            >
                              <OIcon name="delete-outline" size="sm" />
                            </OButton>
                            <OButton
                              :aria-label="t('common.add')"
                              data-test="alert-variables-add-variable-btn"
                              v-if="index === lastVariableIndex"
                              variant="ghost"
                              size="icon-circle-sm"
                              @click="addVariable"
                            >
                              <OIcon name="add" size="sm" />
                            </OButton>
                          </div>
                        </template>
                      </template>
                    </div></div></OSettingRow
              ></AlertTierPlace></div
          ></Teleport>

          <div class="flex flex-col">
            <AlertTierPlace id="tags">
              <OSettingRow
                v-if="tierShows('tags')"
                :label="t('alerts.tags')"
                :description="t('alerts.sections.rows.tagsHelp')"
                fill
              >
                <OFormTagInput
                  name="tags"
                  :placeholder="t('alerts.placeholders.addTag')"
                  :aria-label="t('alerts.tags')"
                  data-test="alert-tags-input"
                />
              </OSettingRow>
            </AlertTierPlace>
            <AlertTierPlace id="priority">
              <OSettingRow
                v-if="tierShows('priority')"
                :label="t('alerts.priority')"
                :description="t('alerts.sections.rows.priorityHelp')"
                fill
              >
                <OFormSelect
                  name="priority"
                  :aria-label="t('alerts.priority')"
                  :options="priorityOptions"
                  :searchable="false"
                  clearable
                  width="md"
                  :placeholder="
                    oncallEnabled ? t('alerts.priorityUnsetPagesAs') : t('alerts.priorityUnset')
                  "
                  data-test="alert-priority-select"
                />
              </OSettingRow>
            </AlertTierPlace>
            <!-- The escape hatch for an alert whose identity dimensions cannot
                 express its owner. Normally routing works it out. -->
            <Teleport
              :to="sectionTargets?.advancedOncall"
              :disabled="!sectionTargets?.advancedOncall"
            >
              <AlertTierPlace id="oncall">
                <OSettingRow
                  v-if="(oncallEnabled && tierShows('oncall')) || oncallTeamLocked"
                  :label="t('alerts.oncallTeam')"
                  :description="oncallTeamLocked ? undefined : t('alerts.oncallTeamTooltip')"
                  fill
                >
                  <div class="flex items-center gap-2">
                    <OFormSelect
                      name="oncall_team"
                      :aria-label="t('alerts.oncallTeam')"
                      :options="oncallTeamOptions"
                      clearable
                      width="md"
                      :placeholder="t('alerts.oncallTeamPlaceholder')"
                      data-test="alert-oncall-team-select"
                    >
                      <template #empty>{{ t("alerts.oncallTeamNoTeams") }}</template>
                    </OFormSelect>
                    <OTooltip v-if="oncallTeamLocked" :content="oncallLockReason" side="right">
                      <span class="inline-flex" data-test="alert-oncall-team-locked">
                        <OIcon name="lock" size="sm" />
                      </span>
                    </OTooltip>
                  </div>
                </OSettingRow>
              </AlertTierPlace>
            </Teleport>
          </div>

          <Teleport
            :to="sectionTargets?.advancedDetails"
            :disabled="!sectionTargets?.advancedDetails"
          >
            <AlertTierPlace id="description">
              <AlertSentenceRow
                v-if="tierShows('description')"
                :label="t('alerts.description')"
                data-test="add-alert-description-row"
              >
                <div
                  :class="descriptionFocused && '[&_textarea]:field-sizing-content'"
                  @focusin="onDescriptionFocus"
                  @focusout="descriptionFocused = false"
                >
                  <OFormTextarea
                    name="description"
                    :aria-label="t('alerts.description')"
                    data-test="add-alert-description-textarea"
                    :placeholder="t('alerts.sections.rows.descriptionPlaceholder')"
                    :rows="descriptionFocused ? 6 : 3"
                  />
                </div>
              </AlertSentenceRow>
            </AlertTierPlace>
            <!-- Composite alerts store no runbook, so the field would save nothing there. -->
            <AlertSentenceRow
              v-if="!isComposite"
              :label="t('alerts.runbookUrl')"
              :info="t('alerts.runbookUrlTooltip')"
              data-test="add-alert-runbook-url-row"
            >
              <OFormInput
                name="runbook_url"
                type="url"
                :aria-label="t('alerts.runbookUrl')"
                :placeholder="raw('https://')"
                class="max-w-field-width-lg"
                data-test="alert-runbook-url-input"
                :validators="runbookValidators"
                :listeners="runbookListeners"
              />
            </AlertSentenceRow>
          </Teleport>
        </div>
      </div>
    </div>
    <AlertSettingsHelpDrawer
      v-model:open="helpDrawerOpen"
      :topic="helpTopic"
      :templates="templates"
      :current-template="templateValue || ''"
      :selected-destinations="selectedDestinations"
      :destinations="destinations"
      :context-attributes="variableRows"
      :row-template="rowTemplateValue"
      :row-template-type="rowTemplateTypeValue"
      :facts="previewFacts"
      :extra="previewExtra"
      @apply:template="onApplyTemplate"
    />
  </div>
</template>

<script lang="ts">
import {
  defineComponent,
  ref,
  computed,
  inject,
  nextTick,
  onMounted,
  type PropType,
  type Ref,
} from "vue";
import { raw, type I18nText, useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import { getUUID } from "@/utils/zincutils";
import { isLibraryAttribute } from "@/components/alertLibrary/libraryInstall";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OFormToggleGroup from "@/lib/core/ToggleGroup/OFormToggleGroup.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OSettingRow from "@/lib/core/SettingRow/OSettingRow.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormTagInput from "@/lib/forms/TagInput/OFormTagInput.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { FORM_CONTEXT_KEY } from "@/lib/forms/Form/OForm.types";
import { runbookUrlError } from "@/components/alerts/AddAlert.schema";
import AlertSettingsHelpDrawer from "@/components/alerts/AlertSettingsHelpDrawer.vue";
import AlertSentenceRow from "@/components/alerts/AlertSentenceRow.vue";
import AlertTierPlace from "@/components/alerts/AlertTierPlace.vue";
import type { AlertSectionTargets } from "@/components/alerts/alertFormSections";
import { queryClient } from "@/composables/query/queryClient";
import { oncallTeamsQuery } from "@/services/oncall.queries";
import { useTierVisibility } from "@/composables/alerts/useAlertSettingTiers";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { useLockedAffordance } from "@/composables/useLockedAffordance";
import type { OnCallTeam } from "@/ts/interfaces/oncall";

export interface Variable {
  id: string;
  key: string;
  value: string;
}

interface RunbookFieldApi {
  state: { meta: { isBlurred: boolean } };
  validate: (_cause: "change") => unknown;
}

export default defineComponent({
  name: "Step6Advanced",
  components: {
    OSettingRow,
    OFormToggleGroup,
    OToggleGroupItem,
    OButton,
    OIcon,
    OTooltip,
    OFormInput,
    OFormTextarea,
    OFormSelect,
    OFormTagInput,
    AlertSettingsHelpDrawer,
    AlertSentenceRow,
    AlertTierPlace,
  },
  props: {
    // Opt-in: the sectioned alert editor renders the message, on-call and details slices in its own sections.
    sectionTargets: {
      type: Object as PropType<AlertSectionTargets | null>,
      default: null,
    },
    template: {
      type: String,
      default: "",
    },
    templates: {
      type: Array as PropType<any[]>,
      default: () => [],
    },
    contextAttributes: {
      type: Array as PropType<Variable[]>,
      default: () => [],
    },
    description: {
      type: String as unknown as PropType<I18nText>,
      default: raw(""),
    },
    rowTemplate: {
      type: String,
      default: "",
    },
    rowTemplateType: {
      type: String,
      default: "String",
    },
    destinations: {
      type: Array as PropType<any[]>,
      default: () => [],
    },
    selectedDestinations: {
      type: Array as PropType<string[]>,
      default: () => [],
    },
    alertName: {
      type: String,
      default: "",
    },
    streamName: {
      type: String,
      default: "",
    },
    streamType: {
      type: String,
      default: "",
    },
    triggerCondition: {
      type: Object as PropType<any>,
      default: () => ({}),
    },
    streamFields: {
      type: Array as PropType<any[]>,
      default: () => [],
    },
  },
  emits: [
    "update:template",
    "refresh:templates",
    "update:contextAttributes",
    "update:description",
    "update:rowTemplate",
    "update:rowTemplateType",
  ],
  setup(props) {
    const { t } = useI18nTyped();
    const store = useStore();

    // DESCENDANT step (Rule ③): the AddAlert orchestrator provides
    // FORM_CONTEXT_KEY — this is the ONE form all reads/writes go through.
    const form: any = inject(FORM_CONTEXT_KEY, null);

    // Priority options (PT-1). Value is the INTEGER storage id so the form
    // holds exactly what the API serializes — the `P3` form is display only.
    const priorityOptions = [1, 2, 3, 4, 5].map((value) => ({
      label: raw(`P${value}`),
      value,
    }));

    // ── Reactive form reads (single source of truth for preview + help
    //    drawer). ────────────────────────────────────────────────────────────
    const variableRows: Ref<Variable[]> = form.useStore(
      (s: any) => (s.values?.context_attributes ?? []) as Variable[],
    );
    // Library provenance rides in context attributes but is not a variable the user wrote.
    const lastVariableIndex = computed(() =>
      variableRows.value.findLastIndex((v) => !isLibraryAttribute(v?.key)),
    );
    const templateValue = form.useStore((s: any) => (s.values?.template ?? "") as string);
    const descriptionValue = form.useStore((s: any) => (s.values?.description ?? "") as string);
    const rowTemplateValue = form.useStore((s: any) => (s.values?.row_template ?? "") as string);
    const isForecastMode = form.useStore((s: any) => !!s.values?._ui?.forecast);
    const isComposite = form.useStore(
      (s: { values?: { is_real_time?: string } }) => s.values?.is_real_time === "composite",
    );
    const rowTemplateTypeValue = form.useStore(
      (s: any) => (s.values?.row_template_type ?? "String") as string,
    );

    // Checked once the field is left, then on every edit, with the same messages Save gives.
    const runbookValidators = {
      onChange: ({ value, fieldApi }: { value: unknown; fieldApi: RunbookFieldApi }) =>
        fieldApi.state.meta.isBlurred ? (runbookUrlError(value, t) ?? undefined) : undefined,
    };
    const runbookListeners = {
      onBlur: ({ fieldApi }: { fieldApi: RunbookFieldApi }) => fieldApi.validate("change"),
    };

    const formattedTemplates = computed(() => props.templates.map((tpl: any) => tpl.name));

    // Hidden entirely when on-call is off, so an OSS build never shows a
    // control that cannot page anybody.
    const oncallEnabled = computed(() => store.state.zoConfig?.oncall_enabled === true);
    const oncallTeams = ref<OnCallTeam[]>([]);
    const { locked: oncallLicenseLocked, lockedReason: oncallLockReason } =
      useLicenseLock("oncall");
    const oncallAccess = useLockedAffordance("oncall");
    const oncallTeamValue = form.useStore((s: any) => (s.values?.oncall_team ?? "") as string);
    const lockedTargetNames = form.useStore(
      (s: any) => s.values?._ui?.lockedTargetNames as Record<string, string> | undefined,
    );
    // Shown only with a team to see or clear: with none, a locked picker has nothing to offer.
    const oncallTeamLocked = computed(
      () =>
        oncallLicenseLocked.value && oncallAccess.value.visible && !!oncallTeamValue.value.trim(),
    );
    const oncallTeamOptions = computed(() => {
      if (oncallTeamLocked.value) {
        const name = lockedTargetNames.value?.[oncallTeamValue.value];
        return [
          {
            label: name ? raw(name) : t("alerts.lockedTeamFallback"),
            value: oncallTeamValue.value,
          },
        ];
      }
      return oncallTeams.value.map((team) => ({ label: raw(team.name), value: team.id }));
    });

    // A failed lookup leaves the picker empty rather than blocking the save:
    // the field is optional, and routing still resolves from ownership.
    onMounted(async () => {
      if (!oncallEnabled.value) return;
      try {
        oncallTeams.value = await queryClient.fetchQuery(
          oncallTeamsQuery(store.state.selectedOrganization.identifier),
        );
      } catch {
        oncallTeams.value = [];
      }
    });

    // NOTE: these two messages contain `{name}` / `{timestamp}` — END-USER row
    // template syntax, NOT i18n params. Their braces are escaped in en.json
    // (`{'{'}` / `{'}'}`) so vue-i18n emits them verbatim instead of trying to
    // interpolate them. Advanced.spec.ts asserts the rendered strings.
    const rowTemplatePlaceholder = computed(() => {
      return rowTemplateTypeValue.value === "Json"
        ? t("alerts.advanced.rowTemplatePlaceholderJson")
        : t("alerts.advanced.rowTemplatePlaceholderString");
    });

    // ── Field-array add/remove — mutate the form (Rule ①), never a local ref.
    //    The OForm* fields write their own values; no emit mirror is needed —
    //    the ONE form is the single source of truth. ───────────────────────────
    const addVariable = () => {
      form.pushFieldValue("context_attributes", {
        id: getUUID(),
        key: "",
        value: "",
      });
    };

    const removeVariable = (index: number) => {
      form.removeFieldValue("context_attributes", index);
    };

    const helpDrawerOpen = ref(false);
    const helpTopic = ref<"template" | "variables" | "rowTemplate">("template");
    const openHelp = (topic: "template" | "variables" | "rowTemplate") => {
      helpTopic.value = topic;
      helpDrawerOpen.value = true;
    };

    // Facts the preview can render truthfully from data the form already
    // holds — surfaced as "your data" (live) rather than chipped. Runtime-only
    // values (count, trigger time, rows) stay sample/opaque.
    const previewFacts = computed(() => ({
      alert_name: props.alertName,
      stream_name: props.streamName,
      stream_type: props.streamType,
      alert_operator: props.triggerCondition?.operator,
      alert_threshold: props.triggerCondition?.threshold,
      alert_period: props.triggerCondition?.period,
    }));

    // The user's typed context variables ({key} -> value) are real data → live.
    // Stream field NAMES are known but their runtime values are not, so they
    // are passed through and the composable keeps them opaque (not faked).
    const previewExtra = computed(() => ({
      contextVariables: (variableRows.value || []).reduce(
        (acc: Record<string, string>, v: Variable) => {
          if (v.key) acc[v.key] = v.value;
          return acc;
        },
        {},
      ),
      streamFields: (props.streamFields || [])
        .map((c: any) => (typeof c === "string" ? c : c?.value))
        .filter((name: any): name is string => !!name),
    }));

    const onApplyTemplate = (name: string) => {
      form.setFieldValue("template", name);
    };

    const tierShows = useTierVisibility();
    const descriptionFocused = ref(false);
    // The box grows on focus, after the browser scrolled it into view.
    // A field that grows on focus can end below the scroller, so bring it back once it has grown.
    const revealFocused = async (event: FocusEvent) => {
      await nextTick();
      (event.target as HTMLElement | null)?.scrollIntoView?.({ block: "nearest" });
    };
    const onDescriptionFocus = async (event: FocusEvent) => {
      descriptionFocused.value = true;
      await revealFocused(event);
    };

    return {
      tierShows,
      descriptionFocused,
      onDescriptionFocus,
      revealFocused,
      raw,
      priorityOptions,
      oncallEnabled,
      oncallTeamLocked,
      oncallLockReason,
      oncallTeamOptions,
      t,
      store,
      variableRows,
      lastVariableIndex,
      isLibraryAttribute,
      templateValue,
      descriptionValue,
      rowTemplateValue,
      isForecastMode,
      isComposite,
      rowTemplateTypeValue,
      formattedTemplates,
      rowTemplatePlaceholder,
      addVariable,
      removeVariable,
      helpDrawerOpen,
      helpTopic,
      openHelp,
      previewFacts,
      previewExtra,
      onApplyTemplate,
      runbookValidators,
      runbookListeners,
    };
  },
});
</script>
