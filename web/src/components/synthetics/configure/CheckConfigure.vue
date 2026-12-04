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
import { computed, ref } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { grepLength, SCRIPT_GREP_MAX } from "@/utils/synthetics/playwrightScript";
import OInput from "@/lib/forms/Input/OInput.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OText from "@/lib/core/Typography/OText.vue";
import type {
  BrowserCheck,
  SyntheticCheckType,
  SyntheticsLocation,
  SyntheticsFolder,
  SyntheticsDevice,
} from "@/types/synthetics";
import OSplitter from "@/lib/core/Splitter/OSplitter.vue";
import useCheckWizardUi, {
  VARIABLES_SPLITTER_LIMITS,
} from "@/composables/synthetics/useCheckWizardUi";
import CheckDetails from "./CheckDetails.vue";
import type { VariableSuggestion } from "../variables/suggestions";
import CheckAuthNetwork from "./CheckAuthNetwork.vue";
import CheckVariablesPanel from "./CheckVariablesPanel.vue";
import CheckSchedule from "./CheckSchedule.vue";
import CheckRetries from "./CheckRetries.vue";
import CheckAlerts from "./CheckAlerts.vue";
import CheckLocations from "./CheckLocations.vue";
import CheckEnvironments from "./CheckEnvironments.vue";
import CheckBrowserDevices from "./CheckBrowserDevices.vue";
import CheckCapture from "./CheckCapture.vue";

const props = withDefaults(
  defineProps<{
    check: BrowserCheck;
    checkType?: SyntheticCheckType;
    locations?: SyntheticsLocation[];
    browsers?: string[];
    devices?: SyntheticsDevice[];
    destinations?: string[];
    folders?: SyntheticsFolder[];
    foldersLoading?: boolean;
    validationErrors?: Record<string, string>;
    /** Protocol checks show the private-locations subsection + setup CTA. */
    allowPrivateLocations?: boolean;
    /** When true, CheckLocations shows skeleton rows instead of the list. */
    loadingLocations?: boolean;
    /** Forwarded verbatim to `CheckDetails`: the hint under the Starting URL field. */
    targetHint?: I18nText;
    /** Rows offered on `{{` in the target field; the protocol view passes nothing. */
    variableSuggestions?: VariableSuggestion[];
    /** Host-owned Variables panel state; undefined keeps the panel always open. */
    variablesPanelOpen?: boolean;
    /** A Playwright script check: no auth panel, private locations only, a Test filter. */
    scriptMode?: boolean;
    scriptReadOnly?: boolean;
    /** Shown under the Test filter after a failed save. */
    scriptGrepError?: string;
  }>(),
  // An explicit undefined default stops Vue casting an omitted Boolean prop to false.
  { variablesPanelOpen: undefined },
);

const { t } = useI18nTyped();

// Browser/http take a full URL; tcp/tls/ssh take a bare host (the server
// rejects URLs for those types — validate_host_target).
const isHostTarget = computed(() => ["tcp", "tls", "ssh"].includes(props.checkType ?? "browser"));
// Target field wording: browser keeps "Starting URL"; http is a plain "URL".
const targetLabel = computed(() => {
  if (isHostTarget.value) return t("synthetics.checkDetails.hostTarget");
  if (props.checkType === "http") return t("synthetics.checkDetails.urlTarget");
  return undefined;
});
const targetPlaceholder = computed(() => {
  if (isHostTarget.value) return t("synthetics.checkDetails.hostTargetPlaceholder");
  if (props.checkType === "http") return t("synthetics.checkDetails.urlTargetPlaceholder");
  return undefined;
});
// Basic auth + variables only make sense where the probe sends them today.
const showAuthNetwork = computed(() => ["browser", "http"].includes(props.checkType ?? "browser"));
// A script reads variables and secrets itself, so the auth panel is not rendered.
const showAuthPanel = computed(() => showAuthNetwork.value && !props.scriptMode);

const grepAboutOpen = ref(false);
const grep = computed(() => props.check.script?.grep ?? "");
const grepError = computed<I18nText | undefined>(() => {
  if (props.scriptGrepError) return raw(props.scriptGrepError);
  if (grepLength(grep.value) > SCRIPT_GREP_MAX) return t("synthetics.script.grep.tooLong");
  return undefined;
});
function onGrep(value: string | number | null | undefined) {
  if (!props.check.script || props.scriptReadOnly) return;
  const text = String(value ?? "");
  emit("update:check", {
    ...props.check,
    script: { ...props.check.script, grep: text ? text : null },
  });
}

const showVariablesPanel = computed(
  () => showAuthNetwork.value && !props.scriptMode && (props.variablesPanelOpen ?? true),
);

// Shared with the Journey page so a drag on either page carries to the other.
// Check types with no variables pin the content pane to 100% — the panel and
// separator disappear without duplicating the form column in the template.
const { variablesSplitter } = useCheckWizardUi();
const splitterValue = computed({
  get: () => (showVariablesPanel.value ? variablesSplitter.value : 100),
  set: (v: number) => (variablesSplitter.value = v),
});
const splitterLimits = computed<[number, number]>(() =>
  showVariablesPanel.value ? VARIABLES_SPLITTER_LIMITS : [100, 100],
);
const emit = defineEmits<{
  "update:check": [value: BrowserCheck];
  "refresh:destinations": [];
  "new-location": [];
  "add-agent": [locationId: string];
  "refresh-locations": [];
  "close-variables-panel": [];
}>();

function handleUpdate(value: BrowserCheck) {
  // A read-only script check keeps its saved configuration.
  if (props.scriptReadOnly) return;
  emit("update:check", value);
}
</script>

<template>
  <OSplitter
    v-model="splitterValue"
    :limits="splitterLimits"
    :disable="!showVariablesPanel"
    :separator="showVariablesPanel"
    class="h-full min-h-0"
  >
    <template #before>
      <div class="h-full min-h-0 overflow-y-auto">
        <div class="w-full px-6 py-4">
          <!-- A fieldset disables every native control inside it for a read-only script check. -->
          <fieldset
            :disabled="scriptReadOnly"
            class="m-0 max-w-[53.75rem] min-w-0 border-0 p-0"
            data-test="synthetics-check-configure-fieldset"
          >
            <slot name="before-sections" />
            <CheckDetails
              :check="check"
              :folders="folders ?? []"
              :folders-loading="foldersLoading"
              :validation-errors="props.validationErrors ?? {}"
              :target-label="targetLabel"
              :target-placeholder="targetPlaceholder"
              :target-hint="targetHint"
              :variable-suggestions="variableSuggestions"
              data-test="synthetics-check-configure-details"
              @update:check="handleUpdate"
            />
            <!-- Per-type request/config card (protocol checks) — filled by the parent view -->
            <slot name="type-config" />
            <CheckAuthNetwork
              v-if="showAuthPanel"
              :check="check"
              :validation-errors="props.validationErrors ?? {}"
              data-test="synthetics-check-configure-auth-network"
              @update:check="handleUpdate"
            />
            <CheckSchedule
              :check="check"
              :validation-errors="props.validationErrors ?? {}"
              data-test="synthetics-check-configure-schedule"
              @update:check="handleUpdate"
            />
            <CheckRetries
              :check="check"
              :validation-errors="props.validationErrors ?? {}"
              data-test="synthetics-check-configure-retries"
              @update:check="handleUpdate"
            />
            <CheckAlerts
              :check="check"
              :destinations="destinations ?? []"
              :validation-errors="props.validationErrors ?? {}"
              data-test="synthetics-check-configure-alerts"
              @update:check="handleUpdate"
              @refresh:destinations="emit('refresh:destinations')"
            />
            <CheckLocations
              :check="check"
              :locations="locations ?? []"
              :allow-private="allowPrivateLocations || scriptMode"
              :script-mode="scriptMode"
              :validation-errors="props.validationErrors ?? {}"
              :loading-locations="loadingLocations ?? false"
              data-test="synthetics-check-configure-locations"
              @update:check="handleUpdate"
              @new-location="emit('new-location')"
              @add-agent="(id: string) => emit('add-agent', id)"
              @refresh-locations="emit('refresh-locations')"
            />
            <CheckEnvironments
              :check="check"
              data-test="synthetics-check-configure-environments"
              @update:check="handleUpdate"
            />
            <CheckBrowserDevices
              v-if="(checkType ?? 'browser') === 'browser'"
              :check="check"
              :browsers="browsers"
              :devices="devices"
              :validation-errors="props.validationErrors ?? {}"
              data-test="synthetics-check-configure-browser-devices"
              @update:check="handleUpdate"
            />
            <!-- <CheckRUM
        v-if="(checkType ?? 'browser') === 'browser'"
        :check="check"
        :check-type="checkType"
        data-test="synthetics-check-configure-rum"
        @update:check="handleUpdate"
      /> -->
            <CheckCapture
              v-if="(checkType ?? 'browser') === 'browser'"
              :check="check"
              :script-mode="scriptMode"
              data-test="synthetics-check-configure-capture"
              @update:check="handleUpdate"
            />
            <div
              v-if="scriptMode"
              class="rounded-default border-border-default mb-4 border"
              data-test="synthetics-check-configure-script-advanced"
            >
              <div class="border-border-default flex items-center border-b px-3 py-2.5">
                <div class="rounded-default bg-accent me-2 h-4 w-[0.1875rem] shrink-0" />
                <h3 class="text-text-heading text-base font-semibold">
                  {{ t("synthetics.script.advanced") }}
                </h3>
              </div>
              <div class="flex flex-col gap-1 px-3 py-2">
                <div class="flex items-center gap-1">
                  <label for="synthetics-script-grep" class="text-text-body text-sm font-medium">{{
                    t("synthetics.script.grep.label")
                  }}</label>
                  <OPopover
                    v-model:open="grepAboutOpen"
                    side="bottom"
                    align="start"
                    :aria-label="t('synthetics.script.grep.about')"
                  >
                    <template #trigger>
                      <OButton
                        variant="ghost"
                        size="xs"
                        icon-left="info-outline"
                        data-test="synthetics-script-grep-about-btn"
                      >
                        <span class="max-md:sr-only">{{ t("synthetics.script.grep.about") }}</span>
                      </OButton>
                    </template>
                    <p class="w-96 max-w-[calc(100vw-1.5rem)] p-3 leading-5">
                      <OText variant="meta">{{ t("synthetics.script.grep.aboutBody") }}</OText>
                    </p>
                  </OPopover>
                </div>
                <OInput
                  id="synthetics-script-grep"
                  :model-value="grep"
                  :placeholder="t('synthetics.script.grep.placeholder')"
                  :maxlength="SCRIPT_GREP_MAX * 2 + 1"
                  :readonly="scriptReadOnly"
                  :error="!!grepError"
                  :error-message="grepError"
                  data-test="synthetics-script-grep-input"
                  @update:model-value="onGrep"
                />
              </div>
            </div>
            <slot name="after-sections" />
          </fieldset>
        </div>
      </div>
    </template>
    <template #separator>
      <div
        class="hover:bg-table-resize-handle h-full w-1 bg-transparent transition-colors duration-300"
      />
    </template>
    <template #after>
      <CheckVariablesPanel
        v-if="showVariablesPanel"
        :check="check"
        @update:check="handleUpdate"
        @close="emit('close-variables-panel')"
      />
    </template>
  </OSplitter>
</template>
