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

<!--
  The Script step of a Playwright script check: file name, upload, the Monaco
  editor, the size counter, the runner version and the signature state.
  Without the Q1 permission the step is read-only: no input, no upload.
-->
<script setup lang="ts">
import { computed, ref } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { BrowserScript, SyntheticsLocation } from "@/types/synthetics";
import {
  locationRequiresSignature,
  runnerVersions,
  scriptByteSize,
  scriptLineCount,
  SCRIPT_MAX_BYTES,
  toKiB,
  validateScriptFilename,
  validateScriptUpload,
  type ScriptFileError,
} from "@/utils/synthetics/playwrightScript";
import useBreakpoint from "@/composables/useBreakpoint";
import CodeQueryEditor from "@/components/CodeQueryEditor.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OFile from "@/lib/forms/File/OFile.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";

const props = defineProps<{
  script: BrowserScript;
  /** Saved check, no Q1 permission: the script can be read, not changed. */
  readOnly?: boolean;
  /** The locations ticked in Configure, for the runner versions and the signature warning. */
  chosenLocations: SyntheticsLocation[];
  /** The current probe release, shown before a location is chosen. */
  releaseVersion: string;
  /** The source as last saved, so an edit of a signed script reads as needing a new signature. */
  savedSource?: string | null;
  /** Shown under the file name after a failed save. */
  filenameError?: string;
  sourceError?: string;
}>();
const emit = defineEmits<{ "update:script": [value: BrowserScript] }>();

const { t } = useI18nTyped();
const { isMobile, isTablet } = useBreakpoint();

const fileRef = ref<InstanceType<typeof OFile> | null>(null);
const uploadError = ref<ScriptFileError>(null);
const signingOpen = ref(false);

function patch(next: Partial<BrowserScript>) {
  emit("update:script", { ...props.script, ...next });
}

const bytes = computed(() => scriptByteSize(props.script.source));
const sizeText = computed(() =>
  t("synthetics.script.editor.size", {
    size: toKiB(bytes.value),
    max: toKiB(SCRIPT_MAX_BYTES),
    lines: scriptLineCount(props.script.source),
  }),
);
const overSize = computed(() => bytes.value > SCRIPT_MAX_BYTES);

const filenameMessage = computed<I18nText | null>(() => {
  if (props.filenameError) return raw(props.filenameError);
  if (props.script.filename && !validateScriptFilename(props.script.filename))
    return t("synthetics.script.editor.filenameInvalid");
  return null;
});

const versions = computed(() => runnerVersions(props.chosenLocations, props.releaseVersion));

const signatureRequired = computed(() => props.chosenLocations.some(locationRequiresSignature));

type SignatureState = "signed" | "unsigned" | "stale";
const signatureState = computed<SignatureState>(() => {
  if (!props.script.signature) return "unsigned";
  if (props.savedSource != null && props.savedSource !== props.script.source) return "stale";
  return "signed";
});
const signatureLabel = computed(() => {
  if (signatureState.value === "signed") return t("synthetics.script.editor.signatureSigned");
  if (signatureState.value === "stale") return t("synthetics.script.editor.signatureStale");
  return t("synthetics.script.editor.signatureUnsigned");
});

/** Phones move upload, version and signature into the overflow menu; tablets keep upload. */
const uploadInMenu = computed(() => isMobile.value);
const infoInMenu = computed(() => isMobile.value || isTablet.value);

function openUpload() {
  if (props.readOnly) return;
  fileRef.value?.open();
}

/** `Blob.text()` where the browser has it, FileReader otherwise. */
function readText(file: File): Promise<string> {
  if (typeof file.text === "function") return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

async function onFile(value: File | File[] | null) {
  const file = Array.isArray(value) ? value[0] : value;
  if (!file) return;
  const error = validateScriptUpload(file.name, file.size);
  uploadError.value = error;
  if (error) return;
  const source = await readText(file);
  if (scriptByteSize(source) > SCRIPT_MAX_BYTES) {
    uploadError.value = "tooLarge";
    return;
  }
  patch({ filename: file.name, source });
}

const uploadErrorText = computed<I18nText | null>(() => {
  if (uploadError.value === "filename") return t("synthetics.script.editor.uploadErrorFilename");
  if (uploadError.value === "tooLarge") return t("synthetics.script.editor.uploadErrorTooLarge");
  return null;
});
</script>

<template>
  <div class="flex h-full min-h-0 flex-col gap-2 p-3" data-test="synthetics-script-step">
    <div class="flex flex-wrap items-end gap-2 max-md:flex-col max-md:items-stretch">
      <div class="min-w-0 flex-1">
        <OInput
          :model-value="script.filename"
          :label="t('synthetics.script.editor.filename')"
          :help-text="filenameMessage ? undefined : t('synthetics.script.editor.filenameHint')"
          :error="!!filenameMessage"
          :error-message="filenameMessage ?? undefined"
          :readonly="readOnly"
          :maxlength="110"
          data-test="synthetics-script-filename-input"
          @update:model-value="patch({ filename: String($event ?? '') })"
        />
      </div>
      <div class="flex flex-wrap items-center gap-2 pb-1">
        <OButton
          v-if="!uploadInMenu && !readOnly"
          variant="outline"
          size="sm"
          icon-left="upload"
          data-test="synthetics-script-upload-btn"
          @click="openUpload"
        >
          {{ t("synthetics.script.editor.upload") }}
        </OButton>
        <template v-if="!infoInMenu">
          <OBadge
            v-for="v in versions.versions"
            :key="v.version"
            :variant="versions.mismatch ? 'warning-outline' : 'default-outline'"
            size="sm"
            :data-test="
              versions.mismatch
                ? 'synthetics-script-version-mismatch'
                : 'synthetics-script-runner-version'
            "
          >
            {{ t("synthetics.script.editor.runnerVersion", { version: v.version }) }}
          </OBadge>
          <OBadge
            :variant="signatureState === 'signed' ? 'success-outline' : 'default-outline'"
            size="sm"
            data-test="synthetics-script-signature-badge"
          >
            {{ signatureLabel }}
          </OBadge>
          <OPopover
            v-model:open="signingOpen"
            side="bottom"
            align="end"
            :aria-label="t('synthetics.script.editor.aboutSigning')"
          >
            <template #trigger>
              <OButton
                variant="ghost"
                size="xs"
                icon-left="info-outline"
                data-test="synthetics-script-signature-about-btn"
              >
                <span class="max-md:sr-only">{{ t("synthetics.script.editor.aboutSigning") }}</span>
              </OButton>
            </template>
            <p
              class="w-96 max-w-[calc(100vw-1.5rem)] p-3 leading-5"
              data-test="synthetics-script-signature-about"
            >
              <OText variant="meta">{{ t("synthetics.script.editor.aboutSigningBody") }}</OText>
            </p>
          </OPopover>
        </template>
        <ODropdown v-else side="bottom" align="end">
          <template #trigger>
            <OButton
              variant="ghost"
              size="xs"
              icon-left="more-vert"
              :aria-label="t('synthetics.script.run.moreActions')"
              data-test="synthetics-script-overflow-menu"
            >
              <OTooltip :content="t('synthetics.script.run.moreActions')" side="bottom" />
            </OButton>
          </template>
          <ODropdownItem
            v-if="uploadInMenu && !readOnly"
            icon-left="upload"
            data-test="synthetics-script-upload-btn"
            @select="openUpload"
          >
            {{ t("synthetics.script.editor.upload") }}
          </ODropdownItem>
          <ODropdownItem
            v-for="v in versions.versions"
            :key="v.version"
            disabled
            :data-test="
              versions.mismatch
                ? 'synthetics-script-version-mismatch'
                : 'synthetics-script-runner-version'
            "
          >
            {{ t("synthetics.script.editor.runnerVersion", { version: v.version }) }}
          </ODropdownItem>
          <ODropdownItem disabled data-test="synthetics-script-signature-badge">
            {{ signatureLabel }}
          </ODropdownItem>
          <ODropdownItem
            icon-left="info-outline"
            data-test="synthetics-script-signature-about-btn"
            @select="signingOpen = !signingOpen"
          >
            {{ t("synthetics.script.editor.aboutSigning") }}
          </ODropdownItem>
        </ODropdown>
      </div>
    </div>

    <p
      v-if="infoInMenu && signingOpen"
      class="bg-surface-subtle rounded-default m-0 p-3 leading-5"
      data-test="synthetics-script-signature-about"
    >
      <OText variant="meta">{{ t("synthetics.script.editor.aboutSigningBody") }}</OText>
    </p>

    <!-- OFile owns the picker; its drop zone stays hidden behind the upload button. -->
    <div class="hidden" aria-hidden="true">
      <OFile ref="fileRef" accept=".ts,.js,.mjs" @update:model-value="onFile" />
    </div>

    <OBanner
      v-if="readOnly"
      variant="info"
      dense
      :content="t('synthetics.script.editor.readOnly')"
      data-test="synthetics-script-read-only"
    />
    <OBanner
      v-if="uploadErrorText"
      variant="error-soft"
      dense
      :content="uploadErrorText"
      data-test="synthetics-script-upload-error"
    />
    <OBanner
      v-if="versions.mismatch"
      variant="warning"
      dense
      data-test="synthetics-script-version-mismatch"
    >
      <span class="font-medium">{{ t("synthetics.script.editor.versionMismatch") }}</span>
      {{ t("synthetics.script.editor.versionMismatchBody") }}
      <ul class="m-0 mt-1 list-disc pl-5">
        <li v-for="v in versions.versions" :key="v.version">
          {{
            t("synthetics.script.editor.versionAt", {
              version: v.version,
              locations: v.locations.join(", "),
            })
          }}
        </li>
      </ul>
    </OBanner>
    <OBanner
      v-if="signatureRequired"
      variant="warning"
      dense
      :content="t('synthetics.script.editor.signatureRequired')"
      data-test="synthetics-script-signature-required-warning"
    />

    <OEmptyState
      v-if="!script.source && !readOnly"
      size="inline"
      icon="code"
      :title="t('synthetics.script.editor.empty')"
      data-test="synthetics-script-empty"
    />

    <div
      class="rounded-default border-border-default min-h-[16rem] flex-1 overflow-hidden border"
      :class="{ 'border-status-error-text': overSize || !!sourceError }"
      data-test="synthetics-script-editor"
    >
      <CodeQueryEditor
        editor-id="synthetics-script-editor"
        language="typescript"
        :query="script.source"
        :read-only="readOnly"
        :show-auto-complete="false"
        class="h-full"
        @update:query="patch({ source: String($event ?? '') })"
      />
    </div>
    <div class="flex items-center gap-2 text-xs">
      <span
        :class="overSize ? 'text-status-error-text' : 'text-text-secondary'"
        data-test="synthetics-script-size"
        >{{ sizeText }}</span
      >
      <span v-if="overSize || sourceError" class="text-status-error-text">{{
        sourceError || t("synthetics.script.editor.tooLarge")
      }}</span>
    </div>
  </div>
</template>
