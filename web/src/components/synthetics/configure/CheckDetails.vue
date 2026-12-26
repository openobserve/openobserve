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
import { computed, ref, useId } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { BrowserCheck, ProtocolCheck, SyntheticsFolder } from "@/types/synthetics";
import OInput from "@/lib/forms/Input/OInput.vue";
import OTemplateInput from "@/lib/forms/TemplateInput/OTemplateInput.vue";
import VariableSuggestionRow from "../variables/VariableSuggestionRow.vue";
import type { VariableSuggestion } from "../variables/suggestions";
import { unboundPlaceholders } from "../variables/placeholders";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import PrefillNote from "../prefill/PrefillNote.vue";
import { useSyntheticPrefillView, type TestRunResult } from "../prefill/useSyntheticPrefill";

const props = defineProps<{
  check: BrowserCheck;
  folders?: SyntheticsFolder[];
  /** True while the parent is still fetching the folder list. */
  foldersLoading?: boolean;
  validationErrors?: Record<string, string>;
  /** Override the target field label/placeholder (protocol checks take a host, not a URL). */
  targetLabel?: I18nText;
  targetPlaceholder?: I18nText;
  /** Under the URL field; the host says whether the run opens the Starting URL at all. */
  targetHint?: I18nText;
  /** Rows offered on `{{` in the target field; absent keeps it a plain input. */
  variableSuggestions?: VariableSuggestion[];
  /** Every name the target may use; undefined shows no undefined-variable warning. */
  knownVariables?: ReadonlySet<string>;
}>();
const emit = defineEmits<{ "update:check": [value: BrowserCheck] }>();

const { t } = useI18nTyped();
const tagInputId = useId();
const prefill = useSyntheticPrefillView();
const prefillView = computed(() => prefill?.value ?? null);

const testRunning = ref(false);
const testResult = ref<TestRunResult | null>(null);

async function runTest() {
  const preSaveRun = prefillView.value?.preSaveRun;
  if (!preSaveRun) return;
  testRunning.value = true;
  try {
    testResult.value = await preSaveRun.run(props.check as ProtocolCheck);
  } catch (err) {
    testResult.value = { ok: false, location: "", error: String(err) };
  } finally {
    testRunning.value = false;
  }
}

const testResultText = computed(() => {
  const r = testResult.value;
  if (!r) return "";
  return r.ok
    ? t("synthetics.prefill.testPassed", { location: r.location, status: r.status, ms: r.ms })
    : t("synthetics.prefill.testFailed", { location: r.location, error: r.error });
});

function update(patch: Partial<BrowserCheck>) {
  emit("update:check", { ...props.check, ...patch });
}

const name = computed({
  get: () => props.check.name,
  set: (v: string) => update({ name: v }),
});

const folder = computed({
  get: () => props.check.folder ?? "",
  set: (v: string | number | boolean | null | undefined) =>
    update({ folder: v != null ? String(v) : undefined }),
});

const enabled = computed({
  get: () => props.check.enabled,
  set: (v: boolean) => update({ enabled: v }),
});

const url = computed({
  get: () => props.check.url,
  set: (v: string) => update({ url: v }),
});

const unboundNames = computed(() =>
  props.knownVariables ? unboundPlaceholders(props.check.url ?? "", props.knownVariables) : [],
);

const description = computed({
  get: () => props.check.description ?? "",
  set: (v: string) => update({ description: raw(v) }),
});

const tagInput = ref("");

// No fabricated fallback option. The loaded list always carries a "default"
// entry (getFoldersListByType prepends one), so an empty list means the fetch
// has not landed — and standing a fake "Default" in for it made a failed load
// look identical to an org that only has the default folder, while the select
// rendered the unresolvable id verbatim.
const folderOptions = computed(() =>
  (props.folders ?? []).map((f) => ({ label: raw(f.name), value: f.folderId })),
);

function addTag() {
  const tag = tagInput.value.trim();
  if (!tag) return;
  if (props.check.tags.includes(tag)) {
    tagInput.value = "";
    return;
  }
  update({ tags: [...props.check.tags, tag] });
  tagInput.value = "";
}

function removeTag(index: number) {
  const tags = [...props.check.tags];
  tags.splice(index, 1);
  update({ tags });
}

function handleTagKeydown(event: KeyboardEvent) {
  if (event.key === "Enter") {
    event.preventDefault();
    addTag();
  }
}
</script>

<template>
  <div class="rounded-default border-border-default mb-4 border">
    <div class="border-border-default flex items-center border-b px-3 py-2.5">
      <div class="rounded-default bg-accent me-2 h-4 w-[0.1875rem] shrink-0" />
      <h3 class="text-text-heading text-base font-semibold">
        {{ t("synthetics.checkDetails.title") }}
      </h3>
    </div>
    <div class="flex flex-col gap-4 px-3 py-2">
      <OInput
        v-model="name"
        :label="t('synthetics.checkDetails.name')"
        required
        :error="!!props.validationErrors?.name"
        :error-message="raw(props.validationErrors?.name)"
        :placeholder="t('synthetics.checkDetails.namePlaceholder')"
        data-test="synthetics-check-details-name-input"
      />

      <OSelect
        v-model="folder"
        :label="t('synthetics.checkDetails.folder')"
        :options="folderOptions"
        :loading="props.foldersLoading"
        :error="!!props.validationErrors?.folder"
        :error-message="raw(props.validationErrors?.folder)"
        :placeholder="t('synthetics.checkDetails.folderPlaceholder')"
        data-test="synthetics-check-details-folder-select"
      >
        <template #empty>{{
          props.foldersLoading
            ? t("synthetics.checkDetails.foldersLoading")
            : t("synthetics.checkDetails.foldersUnavailable")
        }}</template>
      </OSelect>
      <PrefillNote
        v-if="prefillView?.notes.folder"
        chip
        :text="prefillView.notes.folder"
        class="-mt-3"
        data-test="synthetics-prefill-note-folder"
      />

      <OSwitch
        v-model="enabled"
        :label="t('synthetics.checkDetails.enabled')"
        data-test="synthetics-check-details-enabled-switch"
      />

      <OTemplateInput
        v-model="url"
        :label="targetLabel ?? t('synthetics.checkDetails.startingUrl')"
        required
        :error="!!props.validationErrors?.url"
        :error-message="raw(props.validationErrors?.url)"
        :placeholder="targetPlaceholder ?? t('synthetics.checkDetails.startingUrlPlaceholder')"
        :help-text="targetHint"
        :suggestions="variableSuggestions"
        data-test="synthetics-check-details-url-input"
      >
        <template #suggestion="{ suggestion, active }">
          <VariableSuggestionRow :suggestion="suggestion" :active="active" />
        </template>
      </OTemplateInput>
      <OBanner
        v-if="unboundNames.length"
        variant="warning"
        data-test="synthetics-check-details-url-unbound-warning"
      >
        {{
          t(
            "synthetics.checkDetails.unboundVariables",
            { names: unboundNames.join(", ") },
            unboundNames.length,
          )
        }}
      </OBanner>
      <div
        v-if="prefillView?.notes.url || prefillView?.preSaveRun"
        class="-mt-3 flex flex-col gap-1"
      >
        <div class="flex flex-wrap items-center gap-2">
          <PrefillNote
            v-if="prefillView.notes.url"
            :chip="prefillView.chips.has('url') && check.url !== ''"
            :text="prefillView.notes.url"
            class="min-w-0 flex-1"
            data-test="synthetics-prefill-note-url"
          />
          <OButton
            v-if="prefillView.preSaveRun"
            variant="outline"
            size="sm"
            :loading="testRunning"
            :disabled="!check.url"
            data-test="synthetics-prefill-test-now"
            @click="runTest"
          >
            {{ t("synthetics.prefill.testNow") }}
          </OButton>
        </div>
        <p
          v-if="testResult"
          class="text-xs"
          :class="testResult.ok ? 'text-status-success-text' : 'text-status-error-text'"
          data-test="synthetics-prefill-test-result"
        >
          {{ testResultText }}
        </p>
      </div>

      <OInput
        v-model="description"
        type="textarea"
        :label="t('synthetics.checkDetails.description')"
        :placeholder="t('synthetics.checkDetails.descriptionPlaceholder')"
        :rows="3"
        data-test="synthetics-check-details-description-textarea"
      />
      <PrefillNote
        v-if="prefillView?.notes.description"
        :text="prefillView.notes.description"
        class="-mt-3"
        data-test="synthetics-prefill-note-description"
      />

      <div>
        <label :for="tagInputId" class="text-text-body mb-1 block text-sm font-medium">{{
          t("synthetics.checkDetails.tags")
        }}</label>
        <div class="mb-2 flex items-center gap-2">
          <OInput
            :id="tagInputId"
            v-model="tagInput"
            :placeholder="t('synthetics.checkDetails.tagPlaceholder')"
            data-test="synthetics-check-details-tag-input"
            class="flex-1"
            @keydown="handleTagKeydown"
          />
          <OButton
            variant="outline"
            size="sm"
            data-test="synthetics-check-details-add-tag-btn"
            @click="addTag"
          >
            {{ t("synthetics.checkDetails.add") }}
          </OButton>
        </div>
        <div v-if="check.tags.length > 0" class="flex flex-wrap gap-2">
          <OTag
            v-for="(tag, index) in check.tags"
            :key="tag"
            size="xs"
            class="px-2"
            type="selectionChip"
          >
            <span class="px-0.5">{{ tag }}</span>
            <OButton
              variant="ghost"
              size="chip"
              :aria-label="t('synthetics.checkDetails.removeTag', { tag })"
              :data-test="`synthetics-check-details-remove-tag-${index}-btn`"
              class="text-text-muted hover:text-text-body transition-colors"
              @click="removeTag(index)"
            >
              <OIcon name="close" size="xs" />
            </OButton>
          </OTag>
        </div>
        <PrefillNote
          v-if="prefillView?.notes.tags"
          chip
          :text="prefillView.notes.tags"
          class="mt-2"
          data-test="synthetics-prefill-note-tags"
        />
      </div>
    </div>
  </div>
</template>
