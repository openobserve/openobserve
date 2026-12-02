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
  TemplatePreviewPanel: live server-rendered preview of a ContentSpec, driven
  by templateService.preview() (Task 12/13 seam). Debounces spec mutations
  300ms before firing the request so a rapid burst of edits collapses into a
  single call. Renders two views per channel: an approximate visual card
  (sanitized via DOMPurify before v-html — the one hard security requirement)
  and the raw wire payload as pretty-printed JSON.

  Test-send (Task 15): a destination picker + "Send test" button that posts
  the CURRENT draft spec to a REAL destination via
  destinationService.testSend(), gated behind a confirm dialog that states
  plainly a real message will be posted. Every rendered title/subject the
  backend sends is prefixed `[TEST] ` — see src/core/src/alerts/notifications/
  test_send.rs. This is the only action in the templates UI that reaches a
  live channel.
-->
<template>
  <div class="flex h-full flex-col gap-3" data-test="template-preview-panel">
    <div class="flex flex-wrap items-end gap-x-4 gap-y-3">
      <!--
        Two unrelated control groups share this row: Channel/Severity only
        change what the PREVIEW BELOW shows (no network call, nothing sent
        anywhere); Destination/Send-test post a REAL `[TEST] `-marked
        message to a live destination. Each group keeps its own text label
        AND is wrapped so the pairing survives `flex-wrap` at any width —
        a single divider element between them (tried first) orphans itself
        with nothing beside it once the row wraps at a narrow panel width.
      -->
      <div class="flex flex-col gap-1">
        <div
          class="text-text-tertiary text-xs"
          data-test="template-preview-panel-playground-heading"
        >
          {{ t("alert_templates.playgroundLabel") }}
        </div>
        <div class="text-text-secondary text-xs" data-test="template-preview-panel-playground-help">
          {{ t("alert_templates.playgroundHelp") }}
        </div>
        <div class="flex flex-wrap items-end gap-3">
          <OSelect
            v-model="channel"
            :label="t('alert_templates.previewChannel')"
            :options="channelOptions"
            width="sm"
            :searchable="false"
            data-test="template-preview-panel-channel-select"
          />
          <OSelect
            v-if="severityOptions.length"
            v-model="severity"
            :label="t('alert_templates.previewSeverity')"
            :options="severityOptions"
            width="sm"
            :searchable="false"
            data-test="template-preview-panel-severity-select"
          />
          <OSelect
            v-model="previewKind"
            :label="t('alert_templates.previewAs')"
            :options="kindOptions"
            width="sm"
            :searchable="false"
            data-test="template-preview-panel-kind-select"
          />
        </div>
        <div class="text-text-secondary text-xs" data-test="template-preview-panel-preview-as-hint">
          {{
            limited
              ? t("alert_templates.previewAsHintLimited")
              : t("alert_templates.previewAsHintAll")
          }}
        </div>
      </div>
      <div v-if="!forbidden" class="border-border-default flex flex-col gap-1 border-s ps-4">
        <div class="text-text-tertiary text-xs">
          {{ t("alert_templates.testSendGroupLabel") }}
        </div>
        <div class="flex flex-wrap items-end gap-3">
          <OSelect
            v-model="selectedDestination"
            :label="t('alert_templates.testSendDestinationLabel')"
            :options="destinationOptions"
            width="sm"
            clearable
            data-test="template-preview-panel-destination-select"
          />
          <OButton
            variant="outline"
            size="sm-action"
            :disabled="!selectedDestination"
            :loading="isTestSending"
            data-test="template-preview-panel-test-send-btn"
            @click="openConfirm"
            >{{ t("alert_templates.testSend") }}</OButton
          >
        </div>
        <div class="text-text-tertiary text-xs" data-test="template-preview-panel-test-send-note">
          {{ t("alert_templates.testSendFixedSample") }}
        </div>
      </div>
    </div>

    <ConfirmDialog
      v-model="showConfirm"
      :title="t('alert_templates.testSendConfirmTitle')"
      :message="t('alert_templates.testSendConfirm')"
      :ok-label="t('alert_templates.testSend')"
      data-test="template-preview-panel-test-send-confirm-dialog"
      @update:ok="runTestSend"
    />

    <div
      v-if="forbidden"
      class="text-text-secondary text-sm"
      role="status"
      data-test="template-preview-panel-forbidden"
    >
      {{ t("alert_templates.previewForbidden") }}
    </div>
    <div
      v-else-if="previewError"
      class="border-border-default bg-surface-panel rounded-default flex flex-wrap items-center gap-2 border p-2 text-sm"
      role="alert"
      data-test="template-preview-panel-error"
    >
      <span class="text-input-error-text">{{
        t("alert_templates.previewFailed", { message: previewError })
      }}</span>
      <OButton
        variant="outline"
        size="sm-action"
        data-test="template-preview-panel-retry-btn"
        @click="fetchPreview"
        >{{ t("common.retry") }}</OButton
      >
    </div>

    <div
      v-if="unknownVariables.length > 0"
      class="flex flex-wrap items-center gap-1"
      data-test="template-preview-panel-unknown-variables-warning"
    >
      <OTag
        variant="warning-soft"
        class="max-w-full leading-snug! wrap-anywhere whitespace-normal!"
        data-test="template-preview-panel-unknown-variables-chip"
      >
        {{ t("alert_templates.unknownVariables") }}: {{ unknownVariables.join(", ") }}
      </OTag>
    </div>

    <div
      v-if="emptyVariables.length > 0"
      class="flex flex-wrap items-center gap-1"
      data-test="template-preview-panel-empty-variables-warning"
    >
      <span
        class="text-text-secondary text-xs wrap-anywhere"
        role="status"
        data-test="template-preview-panel-empty-variables-chip"
      >
        {{
          t(
            "alert_templates.emptyVariablesSummary",
            {
              count: emptyVariables.length,
              kind: t(kindLabelKey(previewKind)),
              names: emptyVariablesText,
            },
            emptyVariables.length,
          )
        }}
      </span>
      <OButton
        v-if="emptyVariables.length > EMPTY_VARIABLES_SHOWN"
        variant="ghost-primary"
        size="xs"
        data-test="template-preview-panel-empty-variables-toggle"
        @click="showAllEmptyVariables = !showAllEmptyVariables"
        >{{
          showAllEmptyVariables ? t("alert_templates.showLess") : t("alert_templates.showAll")
        }}</OButton
      >
    </div>

    <div
      v-if="previewKindNotUsed"
      class="text-text-secondary text-xs"
      role="status"
      data-test="template-preview-panel-kind-not-used-note"
    >
      {{ t("alert_templates.previewKindNotUsedNote", { kind: t(kindLabelKey(previewKind)) }) }}
    </div>

    <OTabs
      data-test="template-preview-panel-view-tabs"
      :model-value="view"
      @update:model-value="(v: unknown) => (view = v as PreviewView)"
    >
      <OTab
        name="visual"
        :label="t('alert_templates.previewApproximate')"
        data-test="template-preview-panel-visual-tab"
      />
      <OTab
        name="raw"
        :label="t('alert_templates.previewRawPayload')"
        data-test="template-preview-panel-raw-tab"
      />
    </OTabs>

    <div class="min-h-0 flex-1 overflow-auto">
      <div
        v-if="isLoading && !previewModel"
        class="text-text-secondary flex items-center gap-2 p-3 text-sm"
        data-test="template-preview-panel-loading"
      >
        <OSpinner size="xs" />
        {{ t("common.loading") }}
      </div>

      <template v-else-if="view === 'visual'">
        <div
          v-if="previewModel"
          class="rounded-surface bg-surface-panel border-border-default flex flex-col gap-2 border p-3"
          :class="slackBarStyle ? 'border-s-4' : ''"
          :style="slackBarStyle"
          data-test="template-preview-panel-visual-card"
        >
          <!-- The card is a NORMALISED shape — the backend returns the same
               preview_model for every channel, only `payload` differs. Without
               naming the channel here, switching the Channel select looks like
               it did nothing, because the card genuinely does not change. -->
          <div
            class="text-text-secondary text-2xs flex items-center gap-1 font-medium"
            data-test="template-preview-panel-channel-badge"
          >
            {{ activeChannelLabel }}
          </div>
          <div class="text-sm font-bold" data-test="template-preview-panel-title">
            {{ previewModel.title }}
          </div>
          <!-- `prose` is load-bearing, not decoration: Tailwind's preflight
               strips <ul> markers and <strong>/<em> emphasis to unstyled, so
               without it the backend's correct HTML renders as flat text and
               bold/bullets look broken to the author. Same treatment the
               dashboard markdown panel uses (MarkdownRenderer.vue). -->
          <!-- eslint-disable-next-line vue/no-v-html -- sanitized via DOMPurify.sanitize above -->
          <!-- No backticks around inline code: real messages show none. -->
          <div
            class="prose prose-sm prose-code:before:content-none prose-code:after:content-none max-w-none text-sm"
            :class="isDark && 'prose-invert'"
            data-test="template-preview-panel-body"
            v-html="sanitizedBodyHtml"
          />
          <div
            v-if="previewModel.fields.length > 0"
            class="grid grid-cols-2 gap-2"
            data-test="template-preview-panel-fields"
          >
            <div
              v-for="(field, index) in previewModel.fields"
              :key="`${field.label}-${index}`"
              class="flex flex-col"
            >
              <span class="text-text-secondary text-xs">{{ field.label }}</span>
              <span class="text-sm">{{ field.value }}</span>
            </div>
          </div>
          <!-- Rows as the real message lists them: the template's row lines win over columns. -->
          <div
            v-if="previewModel.row_lines?.length"
            class="flex flex-col text-sm"
            data-test="template-preview-panel-row-lines"
          >
            <span v-for="(line, index) in previewModel.row_lines" :key="index">{{ line }}</span>
          </div>
          <table
            v-else-if="!previewModel.row_lines && previewModel.rows?.length"
            class="text-sm"
            data-test="template-preview-panel-rows"
          >
            <thead>
              <tr>
                <th
                  v-for="cell in previewModel.rows[0]"
                  :key="cell.label"
                  class="text-text-secondary pe-4 text-start text-xs font-normal"
                >
                  {{ cell.label }}
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, index) in previewModel.rows" :key="index">
                <td v-for="cell in row" :key="cell.label" class="pe-4">{{ cell.value }}</td>
              </tr>
            </tbody>
          </table>
          <div
            v-if="previewModel.links.length > 0 || previewModel.footer || previewModel.detail"
            class="flex flex-wrap gap-2"
            data-test="template-preview-panel-links"
          >
            <OButton
              v-for="(link, index) in previewModel.links"
              :key="`${link.label}-${index}`"
              variant="outline"
              size="sm"
              :data-test="`template-preview-panel-link-${index}`"
              @click="openLink(link.url)"
              >{{ link.label }}</OButton
            >
            <!-- The server names the data button per kind; an older server sends no label. -->
            <OButton
              v-if="previewModel.footer"
              variant="primary"
              size="sm"
              data-test="template-preview-panel-default-link"
              @click="openLink(previewModel.footer)"
              >{{ footerLabel }}</OButton
            >
            <OButton
              v-if="previewModel.detail"
              variant="outline"
              size="sm"
              data-test="template-preview-panel-detail-link"
              @click="openLink(previewModel.detail.url)"
              >{{ previewModel.detail.label }}</OButton
            >
          </div>
          <p
            v-if="slackHiddenLinks.length > 0"
            class="text-text-secondary text-xs"
            data-test="template-preview-panel-slack-hidden-links"
          >
            {{
              t(
                "alert_templates.slackLinksNotShown",
                { count: slackHiddenLinks.length, links: slackHiddenLinks.join(", ") },
                slackHiddenLinks.length,
              )
            }}
          </p>
          <!-- `chart_placeholder` is a BOOLEAN flag from the preview endpoint
               (preview.rs) — a real chart needs a real alert's evaluation
               history, so the preview shows a labeled placeholder box. -->
          <div
            v-if="previewModel.chart_placeholder"
            class="border-border-default text-text-secondary rounded-default border border-dashed p-2 text-center text-xs"
            data-test="template-preview-panel-chart-placeholder"
          >
            {{ t("alert_templates.chartPreviewPlaceholder") }}
          </div>
        </div>
        <!-- The fidelity caveat belongs here, not in the tab label: the tab
             names what the pane shows ("Preview" vs "Payload"), and this line
             sets expectations without making the user wonder what is wrong. -->
        <p
          v-if="previewModel"
          class="text-text-secondary mt-2 text-xs"
          data-test="template-preview-panel-fidelity-note"
        >
          {{ fidelityNote }}
        </p>
        <OEmptyState
          v-else
          preset="no-data"
          :title="t('alert_templates.previewEmptyTitle')"
          data-test="template-preview-panel-empty"
        />
      </template>

      <template v-else>
        <pre
          class="bg-surface-panel rounded-default text-3xs overflow-auto p-3"
          data-test="template-preview-panel-raw-json"
          >{{ rawPayloadJson }}</pre>
      </template>
    </div>
  </div>
</template>

<script lang="ts" setup>
import { destinationsQuery } from "@/services/alert_destination.queries";
import { queryClient } from "@/composables/query/queryClient";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18nTyped, raw, type I18nText } from "@/types/i18n";
import { useStore } from "vuex";
import DOMPurify from "dompurify";
import { useTheme } from "@/composables/useTheme";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import templateService from "@/services/alert_templates";
import destinationService from "@/services/alert_destination";
import type { ContentSpec } from "./contentSpec";
import {
  NOTIFICATION_KINDS,
  kindLabelKey,
  kindsSkippingLimited,
  type NotificationKind,
  type VariableGroup,
} from "@/utils/alerts/notificationKinds";

// Wire values the backend documents for POST …/templates/preview. Kept local
// (not exported) — no other module needs these literal strings.
type PreviewChannel =
  | "slack"
  | "teams_adaptivecard"
  | "teams_messagecard"
  | "email"
  | "webhook"
  | "discord"
  | "pagerduty"
  | "opsgenie"
  | "servicenow"
  | "sns";
type PreviewSeverityOption = "single_level" | "critical" | "warning" | "ok" | "no_data";
type PreviewView = "visual" | "raw";

interface PreviewField {
  label: string;
  value: string;
}
interface PreviewLink {
  label: string;
  url: string;
}
interface PreviewModel {
  title: string;
  body_html: string;
  fields: PreviewField[];
  links: PreviewLink[];
  color: string;
  severity: string | null;
  footer: string | null;
  /** The data button label; absent from an older server, empty when the server has none. */
  footer_label?: string;
  /** The object button; null when the message has none. */
  detail?: PreviewLink | null;
  // Boolean in the backend (preview.rs `chart_placeholder: bool`); the old
  // `string | null` here was a latent type mismatch.
  chart_placeholder: boolean;
  /** The sample's rows, column-ordered. */
  rows?: PreviewField[][];
  /** Set when the template formats each row; shown instead of `rows`. */
  row_lines?: string[] | null;
}
interface PreviewResponseData {
  payload: unknown;
  preview_model: PreviewModel;
  unknown_variables: string[];
  /** Variables the draft uses that render blank in the previewed kind's sample. */
  empty_variables?: string[];
  variable_groups?: VariableGroup[];
  /** Each variable's value for the previewed kind; absent from an older server. */
  variable_samples?: Record<string, string>;
  /** The same samples for every kind; absent from an older server. */
  variable_samples_by_kind?: Record<string, Record<string, string>>;
}

const props = withDefaults(
  defineProps<{
    spec: ContentSpec;
    /** The stored kinds of a template limited to some kinds; [] when it serves every kind. */
    limitedKinds?: NotificationKind[];
    /** The first "Preview as" kind, for example from an override picker link. */
    initialKind?: NotificationKind;
  }>(),
  { limitedKinds: () => [], initialKind: "alert" },
);

const emit = defineEmits<{
  (e: "variable-groups", groups: VariableGroup[]): void;
  (e: "variable-samples", samples: Record<string, string> | null): void;
  (e: "variable-samples-by-kind", samples: Record<string, Record<string, string>> | null): void;
  (e: "kind-change", kind: NotificationKind): void;
}>();

const { t } = useI18nTyped();
// `prose-invert` on the rendered markdown body — the typography plugin's
// light-mode defaults are unreadable on the dark card surface.
const { isDark } = useTheme();
const store = useStore();

const channel = ref<PreviewChannel>("slack");
const severity = ref<PreviewSeverityOption>("critical");
const view = ref<PreviewView>("visual");

const channelOptions = computed(() => [
  { label: t("alert_templates.channelSlack"), value: "slack" },
  { label: t("alert_templates.channelTeamsAdaptiveCard"), value: "teams_adaptivecard" },
  { label: t("alert_templates.channelTeamsMessageCard"), value: "teams_messagecard" },
  { label: t("alert_templates.channelEmail"), value: "email" },
  { label: t("alert_templates.channelWebhook"), value: "webhook" },
  // Every channel a template's title_overrides can target is previewable —
  // the backend preview endpoint parses all of these (preview.rs
  // parse_channel); listing only half was a live-UX-audit incoherence.
  { label: t("alert_templates.channelDiscord"), value: "discord" },
  { label: t("alert_templates.channelPagerduty"), value: "pagerduty" },
  { label: t("alert_templates.channelOpsgenie"), value: "opsgenie" },
  { label: t("alert_templates.channelServicenow"), value: "servicenow" },
  { label: t("alert_templates.channelSns"), value: "sns" },
]);

/** Name of the channel the card is previewing, shown on the card itself. */
const activeChannelLabel = computed(
  () => channelOptions.value.find((o) => o.value === channel.value)?.label ?? channel.value,
);

/**
 * What actually differs per channel. The visual card is normalised, so this
 * line — and the Payload tab — are where a user sees that switching Channel
 * changed anything. Machine-consumer channels get a blunter statement than
 * the human-facing ones.
 */
const fidelityNote = computed(() => {
  switch (channel.value) {
    case "webhook":
      return t("alert_templates.previewFidelityWebhook");
    case "email":
      return t("alert_templates.previewFidelityEmail");
    // Machine-consumed formats: nobody "reads" these — the visual card is a
    // normalized rendering and the Payload tab is the truth.
    case "pagerduty":
    case "opsgenie":
    case "servicenow":
    case "sns":
      return t("alert_templates.previewFidelityMachine");
    default:
      return t("alert_templates.previewFidelityNote");
  }
});

const limited = computed(() => props.limitedKinds.length > 0);
// Kinds whose sends skip this template; alerts always use the destination template.
const skippedKinds = computed(() => kindsSkippingLimited(props.limitedKinds));
// Every kind, also for a limited template: alerts still send it, and a user previews before widening.
const kindOptions = computed(() =>
  NOTIFICATION_KINDS.map((kind) => ({
    label: skippedKinds.value.includes(kind)
      ? t("alert_templates.previewKindNotUsed", { kind: t(kindLabelKey(kind)) })
      : t(kindLabelKey(kind)),
    value: kind,
  })),
);
const previewKind = ref<NotificationKind>(props.initialKind);
const previewKindNotUsed = computed(() => skippedKinds.value.includes(previewKind.value));
// Samples the parent holds from an earlier kind or mount would be labelled with this kind.
watch(
  previewKind,
  (kind) => {
    emit("kind-change", kind);
    emit("variable-samples", null);
    emit("variable-samples-by-kind", null);
  },
  { immediate: true },
);
watch(
  () => props.initialKind,
  (kind) => {
    previewKind.value = kind;
  },
);

// Each kind's own severity words, sent as the level the backend sample renders with.
const severityOptions = computed(() => {
  const option = (label: I18nText, value: string) => ({ label, value });
  switch (previewKind.value) {
    case "incident":
      return [
        option(raw("P1"), "critical"),
        option(raw("P2"), "warning"),
        option(raw("P3"), "single_level"),
        option(raw("P4"), "no_data"),
      ];
    case "synthetics":
      return [
        option(t("alert_templates.severityFailed"), "critical"),
        option(t("alert_templates.severityDegraded"), "warning"),
        option(t("alert_templates.severityFlaky"), "no_data"),
        option(t("alert_templates.severityRecovered"), "ok"),
      ];
    case "downtime":
      return [];
    case "on_call":
      return [
        option(raw("P1"), "critical"),
        option(raw("P2"), "warning"),
        option(raw("P3"), "single_level"),
      ];
    default:
      return [
        option(t("alert_templates.severityCritical"), "critical"),
        option(t("alert_templates.severityWarning"), "warning"),
        option(t("alert_templates.severityOk"), "ok"),
        option(t("alert_templates.severityNoData"), "no_data"),
        option(t("alert_templates.previewSeveritySingle"), "single_level"),
      ];
  }
});
watch(severityOptions, (options) => {
  if (!options.some((o) => o.value === severity.value)) {
    severity.value = (options[0]?.value ?? "single_level") as PreviewSeverityOption;
  }
});

const previewData = ref<PreviewResponseData | null>(null);
const isLoading = ref(false);
// A failed request keeps the last good preview and shows this message instead.
const previewError = ref<string | null>(null);
const forbidden = ref(false);

const previewModel = computed(() => previewData.value?.preview_model ?? null);
const unknownVariables = computed(() => previewData.value?.unknown_variables ?? []);
// The kind the shown response was rendered for; its empty variables say nothing about another kind.
const previewDataKind = ref<NotificationKind | null>(null);
const emptyVariables = computed(() =>
  previewDataKind.value === previewKind.value ? (previewData.value?.empty_variables ?? []) : [],
);
// Only a Slack message carries the severity as a color bar.
const slackBarStyle = computed(() =>
  channel.value === "slack" && previewModel.value?.color
    ? { borderInlineStartColor: previewModel.value.color }
    : undefined,
);
const EMPTY_VARIABLES_SHOWN = 2;
const showAllEmptyVariables = ref(false);
const emptyVariablesText = computed(() => {
  const names = emptyVariables.value;
  if (showAllEmptyVariables.value || names.length <= EMPTY_VARIABLES_SHOWN) return names.join(", ");
  return t("alert_templates.emptyVariablesMore", {
    names: names.slice(0, EMPTY_VARIABLES_SHOWN).join(", "),
    count: names.length - EMPTY_VARIABLES_SHOWN,
  });
});

const sanitizedBodyHtml = computed(() =>
  previewModel.value ? DOMPurify.sanitize(previewModel.value.body_html) : "",
);

const rawPayloadJson = computed(() =>
  previewData.value ? JSON.stringify(previewData.value.payload, null, 2) : "",
);

const footerLabel = computed<I18nText>(() =>
  previewModel.value?.footer_label
    ? raw(previewModel.value.footer_label)
    : t("alert_templates.viewAlertLinkLabel"),
);

// Authored links the real Slack message shows in its context block, read from the rendered payload.
const slackHiddenLinks = computed<string[]>(() => {
  if (channel.value !== "slack" || !previewModel.value || !previewData.value) return [];
  const payload = previewData.value.payload as {
    blocks?: unknown[];
    attachments?: { blocks?: unknown[] }[];
  } | null;
  // The default Slack body puts its blocks in colored attachments; a custom body may use either.
  const blocks = [
    ...(payload?.blocks ?? []),
    ...(payload?.attachments ?? []).flatMap((a) => a.blocks ?? []),
  ];
  // Buttons are counted per URL, so a second link to a URL already shown still counts as hidden.
  const shown = new Map<string, number>();
  for (const block of blocks as { type?: string; elements?: { url?: string }[] }[]) {
    if (block.type !== "actions") continue;
    for (const el of block.elements ?? []) {
      const url = el.url?.trim();
      if (url) shown.set(url, (shown.get(url) ?? 0) + 1);
    }
  }
  for (const value of [previewModel.value.footer, previewModel.value.detail?.url]) {
    const system = value?.trim();
    const left = system ? (shown.get(system) ?? 0) : 0;
    if (system && left > 0) shown.set(system, left - 1);
  }
  return previewModel.value.links
    .filter((link) => {
      const url = link.url.trim();
      const left = shown.get(url) ?? 0;
      if (left > 0) shown.set(url, left - 1);
      return left === 0;
    })
    .map((link) => link.label);
});

const openLink = (url: string) => {
  window.open(url, "_blank", "noopener,noreferrer");
};

// The server reads a missing severity as Critical, so Single-level is sent by name.
const requestSeverity = (): string => severity.value;

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
// Guards against a stale response landing after a newer request was already
// issued (out-of-order network resolution).
let requestSeq = 0;

const fetchPreview = async () => {
  const seq = ++requestSeq;
  const kind = previewKind.value;
  isLoading.value = true;
  try {
    const response = await templateService.preview({
      org_identifier: store.state.selectedOrganization?.identifier,
      data: {
        definition: props.spec,
        channel: channel.value,
        severity: requestSeverity(),
        kind,
      },
    });
    if (seq !== requestSeq) return; // superseded by a newer request
    previewData.value = response.data as PreviewResponseData;
    previewDataKind.value = kind;
    previewError.value = null;
    forbidden.value = false;
    if (previewData.value.variable_groups) {
      emit("variable-groups", previewData.value.variable_groups);
    }
    emit("variable-samples", previewData.value.variable_samples ?? null);
    emit("variable-samples-by-kind", previewData.value.variable_samples_by_kind ?? null);
  } catch (err: any) {
    if (seq !== requestSeq) return;
    if (err?.response?.status === 403) {
      forbidden.value = true;
      return;
    }
    previewError.value =
      err?.response?.data?.message ?? err?.response?.data?.error ?? String(err?.message ?? err);
  } finally {
    if (seq === requestSeq) isLoading.value = false;
  }
};

const schedulePreview = () => {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    fetchPreview();
  }, 300);
};

watch(() => props.spec, schedulePreview, { deep: true, immediate: true });
watch([channel, severity, previewKind], schedulePreview);
// A preview still in flight for the last kind must not land its samples on the new one.
watch(previewKind, () => {
  requestSeq++;
});

onBeforeUnmount(() => {
  if (debounceTimer) clearTimeout(debounceTimer);
});

// --- Test-send (Task 15) ---------------------------------------------------
// Posts a REAL message to a REAL destination. Loading the destination list is
// read-only (list permission); the write/USE permission that actually lets a
// user post is enforced server-side on the test_send route itself — this
// panel enables the button whenever a destination is selected, and lets the
// backend 403 if the user lacks destination-write.
interface DestinationOption {
  label: I18nText;
  value: string;
}

const destinationOptions = ref<DestinationOption[]>([]);
const selectedDestination = ref<string | null>(null);
const showConfirm = ref(false);
const isTestSending = ref(false);

const loadDestinations = async () => {
  try {
    // Same shared query the alert form and destination lists read, so opening
    // this panel reuses their cached list instead of issuing its own request.
    const destinations = await queryClient.fetchQuery(
      destinationsQuery(store.state.selectedOrganization?.identifier, "alert"),
    );
    destinationOptions.value = destinations.map((dest: { name: string }) => ({
      // Destination names are user data, not prose — nothing to translate.
      label: raw(dest.name),
      value: dest.name,
    }));
  } catch {
    destinationOptions.value = [];
  }
};
loadDestinations();

const openConfirm = () => {
  if (!selectedDestination.value) {
    toast({ variant: "error", message: t("alert_templates.testSendNoDestination") });
    return;
  }
  showConfirm.value = true;
};

const runTestSend = async () => {
  if (!selectedDestination.value) return;
  isTestSending.value = true;
  try {
    await destinationService.testSend({
      org_identifier: store.state.selectedOrganization?.identifier,
      destination_name: selectedDestination.value,
      data: { definition: props.spec, kind: previewKind.value },
    });
    toast({ variant: "success", message: t("alert_templates.testSendSuccess") });
  } catch (err: any) {
    // The server's text names the reason, and on a 429 the wait time.
    const serverText = err?.response?.data?.message ?? err?.response?.data?.error;
    const message =
      serverText ??
      (err?.response?.status === 429 ? t("alert_templates.testSendRateLimited") : String(err));
    toast({ variant: "error", message });
  } finally {
    isTestSending.value = false;
  }
};

defineExpose({
  channel,
  severity,
  view,
  selectedDestination,
  runTestSend,
  previewKind,
  previewError,
  forbidden,
});
</script>
