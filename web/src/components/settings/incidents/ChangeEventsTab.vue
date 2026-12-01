<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <div class="grid grid-cols-2 items-start gap-4 max-lg:grid-cols-1">
    <OFormSection variant="plain" :title="t('settings.incidents.changes.send')">
      <template #actions>
        <OTag
          v-if="latestEvent"
          :label="t('settings.incidents.changes.receiving')"
          variant="success-soft"
          size="sm"
        />
      </template>
      <div class="flex flex-col gap-4">
        <p v-if="latestEvent" class="text-text-secondary text-xs">
          {{
            t("settings.incidents.changes.lastEvent", { time: eventTime(latestEvent._timestamp) })
          }}
          <span v-if="total !== undefined">
            · {{ t("settings.incidents.changes.eventCount", total) }}
          </span>
        </p>
        <p class="text-text-secondary text-sm">{{ t("settings.incidents.changes.description") }}</p>
        <div class="flex items-end gap-2">
          <OTag :label="t('settings.incidents.changes.post')" class="mb-2" />
          <OInput
            :model-value="endpoint"
            :label="t('settings.incidents.changes.endpoint')"
            readonly
            class="min-w-0 flex-1 font-mono"
          />
          <OButton
            variant="outline"
            size="icon-sm"
            icon-left="content-copy"
            :aria-label="t('settings.incidents.changes.copyEndpoint')"
            @click="copy(endpoint)"
          />
        </div>
        <div class="flex flex-col gap-2">
          <div class="flex flex-wrap items-end gap-2">
            <OInput
              :model-value="credentialLabel"
              :label="t('settings.incidents.changes.ciToken')"
              readonly
              class="min-w-0 flex-1 font-mono"
            />
            <template v-if="token">
              <OButton
                variant="outline"
                size="icon-sm"
                :icon-left="revealed ? 'visibility-off' : 'visibility'"
                :aria-label="
                  t(
                    revealed
                      ? 'settings.incidents.changes.hideToken'
                      : 'settings.incidents.changes.revealToken',
                  )
                "
                :aria-pressed="revealed"
                :disabled="rotate.isPending.value"
                @click="revealed = !revealed"
              />
              <OButton
                variant="outline"
                size="icon-sm"
                icon-left="content-copy"
                :aria-label="t('settings.incidents.changes.copyToken')"
                :disabled="rotate.isPending.value"
                @click="copy(token)"
              />
            </template>
            <OButton
              v-if="credential && !readOnly"
              variant="outline"
              size="sm"
              :loading="rotate.isPending.value"
              @click="rotateToken"
            >
              {{ t("settings.incidents.changes.rotate") }}
            </OButton>
            <OButton
              v-else-if="sources.isSuccess.value && !readOnly"
              variant="outline"
              size="sm"
              :loading="create.isPending.value"
              @click="createToken"
            >
              {{ t("settings.incidents.changes.createToken") }}
            </OButton>
          </div>
          <div v-if="credential" class="text-text-secondary flex flex-wrap gap-2 text-xs">
            <OTag :label="t('settings.incidents.changes.scope')" size="sm" />
            <span>{{
              t("settings.incidents.changes.createdBy", {
                name: nameOf(credential.created_by),
                date: formatReviewDate(credential.created_at, timezone, t, "d LLL"),
              })
            }}</span>
          </div>
          <p v-if="sources.isError.value" role="alert" class="text-badge-error-soft-text text-xs">
            {{ t("settings.incidents.changes.credentialError") }}
          </p>
          <p v-if="error" role="alert" class="text-badge-error-soft-text text-xs">{{ error }}</p>
          <p class="sr-only" role="status">{{ notice }}</p>
        </div>
        <div class="flex flex-col gap-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="text-text-heading text-sm font-medium">
              {{ t("settings.incidents.changes.example") }}
            </h3>
            <OToggleGroup
              :model-value="example"
              :aria-label="t('settings.incidents.changes.exampleFormat')"
              @update:model-value="setExample"
            >
              <OToggleGroupItem value="curl" size="sm">{{
                t("settings.incidents.changes.curl")
              }}</OToggleGroupItem>
              <OToggleGroupItem value="ci" size="sm">{{
                t("settings.incidents.changes.ciStep")
              }}</OToggleGroupItem>
            </OToggleGroup>
          </div>
          <OCodeBlock :code="exampleCode" :lang="example === 'ci' ? 'yaml' : 'bash'" wrap />
        </div>
      </div>
    </OFormSection>
    <div class="flex flex-col gap-4">
      <OFormSection variant="plain" :title="t('settings.incidents.changes.fields')">
        <OTable
          :columns="fieldColumns"
          :data="fields"
          row-key="field"
          :frame="false"
          :default-columns="false"
          sorting="none"
          pagination="none"
          dense
          wrap
        >
          <template #cell-field="{ row }"
            ><code>{{ row.field }}</code></template
          >
        </OTable>
        <div class="text-text-secondary mt-2 flex flex-col gap-1 text-xs">
          <p>{{ t("settings.incidents.changes.regionNote") }}</p>
          <p>{{ t("settings.incidents.changes.retention", { stream: CHANGE_EVENTS_STREAM }) }}</p>
        </div>
      </OFormSection>
      <OFormSection variant="plain" :title="t('settings.incidents.changes.markers')">
        <template #actions>
          <OTag
            v-if="catalog.isSuccess.value"
            :label="t('settings.incidents.changes.on')"
            size="sm"
          />
        </template>
        <div class="flex flex-col gap-2 text-sm">
          <p class="text-text-secondary">{{ t("settings.incidents.changes.markersHelp") }}</p>
          <p v-if="coverage">
            {{
              t("settings.incidents.changes.coverage", {
                reported: coverage.reported,
                total: coverage.total,
              })
            }}
          </p>
          <p v-else-if="catalog.isPending.value" role="status" class="text-text-secondary">
            {{ t("settings.incidents.loading") }}
          </p>
          <p v-else role="status" class="text-text-secondary">
            {{ t("settings.incidents.changes.coverageUnavailable") }}
          </p>
          <div v-if="coverage?.missing.length" class="flex flex-wrap items-center gap-2 text-xs">
            <span class="text-badge-warning-soft-text">{{
              t("settings.incidents.changes.noVersion")
            }}</span>
            <span>{{ coverage.missing.join(", ") }}</span>
            <OPopover :aria-label="t('settings.incidents.changes.addVersion')">
              <template #trigger>
                <OButton variant="link" size="xs">{{
                  t("settings.incidents.changes.addVersion")
                }}</OButton>
              </template>
              <p class="w-72 max-w-[calc(100vw-2rem)] p-3 text-sm">
                {{ t("settings.incidents.changes.addVersionHelp") }}
              </p>
            </OPopover>
          </div>
        </div>
      </OFormSection>
      <OFormSection variant="plain" :title="t('settings.incidents.changes.latest')">
        <template #actions>
          <ORefreshButton
            :loading="latest.isFetching.value || count.isFetching.value"
            @click="refresh"
          />
        </template>
        <p v-if="latest.isPending.value" role="status" class="text-text-secondary text-sm">
          {{ t("settings.incidents.loading") }}
        </p>
        <p v-else-if="eventsError" role="alert" class="text-badge-error-soft-text text-sm">
          {{ t("settings.incidents.changes.eventsError") }}
        </p>
        <p v-else-if="!events.length" role="status" class="text-text-secondary text-sm">
          {{ t("settings.incidents.changes.noEvents") }}
        </p>
        <ul v-else class="divide-border-subtle divide-y" aria-live="polite">
          <li
            v-for="(event, index) in events"
            :key="`${event._timestamp}-${index}`"
            class="flex flex-wrap items-center gap-x-2 py-2 text-sm"
          >
            <time
              :datetime="new Date(event._timestamp / 1_000).toISOString()"
              class="text-text-secondary text-xs"
            >
              {{ eventTime(event._timestamp) }}
            </time>
            <span class="text-text-heading font-medium">{{ event.service }}</span>
            <OTag :label="t(`settings.incidents.changes.kinds.${event.kind}`)" size="sm" />
            <span class="min-w-0 break-words">{{ event.summary }}</span>
          </li>
        </ul>
      </OFormSection>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { useStore } from "vuex";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import useHttpStreaming from "@/composables/useStreamingSearch";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import {
  alertSourcesQuery,
  createChangeEventsCredentialMutation,
  rotateAlertSourceMutation,
} from "@/services/alert_sources.queries";
import { CHANGE_EVENTS_STREAM, changeEventsQuery } from "@/services/incidentsSettings.queries";
import { servicesQuery } from "@/services/service_versions.queries";
import { useI18nTyped } from "@/types/i18n";
import { incidentZone } from "@/utils/incidents/incidentUnfold";
import { formatReviewDate } from "@/components/incidents/review/reviewDates";

const props = defineProps<{ org: string; readOnly: boolean }>();
const { t } = useI18nTyped();
const store = useStore();
const timezone = computed(() => incidentZone(store.state.timezone));
const example = ref<"curl" | "ci">("curl");
const revealed = ref(false);
const notice = ref("");
const error = ref<string>();
const { confirm } = useConfirmDialog();
const { nameOf } = useOrgUserNames();
const sources = useQuery(() => alertSourcesQuery(props.org));
const credential = computed(() => {
  const credentials = sources.data.value?.filter(
    ({ source_type }) => source_type === "change_events",
  );
  return credentials?.find(({ name }) => name === "ci-change-events") ?? credentials?.[0];
});
const token = computed(() => (props.readOnly ? undefined : credential.value?.token));
const credentialLabel = computed(() => {
  if (!credential.value) return t("settings.incidents.changes.noCredential");
  if (!token.value) return credential.value.name;
  const display = revealed.value
    ? token.value
    : `${token.value.slice(0, 6)}••••••••${token.value.slice(-4)}`;
  return t("settings.incidents.changes.credentialLabel", {
    name: credential.value.name,
    token: display,
  });
});
watch(token, () => {
  revealed.value = false;
});
const rotate = useMutation(() => rotateAlertSourceMutation(props.org));
const create = useMutation(() => createChangeEventsCredentialMutation(props.org));
const endpoint = computed(
  () => `/api/v2/${encodeURIComponent(props.org)}/incidents/changes/{token}`,
);
const stream = useHttpStreaming();
const latest = useQuery(() => changeEventsQuery(props.org, stream));
const events = computed(() => latest.data.value?.events ?? []);
const latestEvent = computed(() => events.value.at(0));
const count = useQuery(() => ({
  ...changeEventsQuery(props.org, stream, true),
  enabled: !!latestEvent.value,
}));
const total = computed(() => count.data.value?.total);
const eventsError = computed(() => {
  const failure: unknown = latest.error.value;
  const response =
    failure && typeof failure === "object" && "response" in failure ? failure.response : undefined;
  return (
    latest.isError.value &&
    !(response && typeof response === "object" && "status" in response && response.status === 404)
  );
});
const catalog = useQuery(() => servicesQuery(props.org, store.state.userInfo?.email ?? ""));
const coverage = computed(() => {
  if (!catalog.data.value) return undefined;
  const versions = new Map<string, boolean>();
  for (const row of catalog.data.value.services) {
    versions.set(
      row.service,
      !!row.newest_version || !!row.active_versions?.length || !!versions.get(row.service),
    );
  }
  const missing = [...versions]
    .filter(([, seen]) => !seen)
    .map(([service]) => service)
    .sort();
  return { missing, total: versions.size, reported: versions.size - missing.length };
});

const examplePayload = {
  service: "orders-api",
  kind: "deploy",
  summary: "v3.1 → v3.2 · DB pool 50 → 10",
  env: "prod",
  region: "us-east-1",
  ref: "v3.2",
  from_ref: "v3.1",
  url: "https://git.shop.example/orders/api/4f2a7",
  author: "ci-deploy",
  rollback:
    "kubectl set image deployment/orders-api orders-api=registry.shop.internal/orders-api:v3.1 -n prod --context prod-east",
};
const exampleCode = computed(() => {
  const command = [
    "curl -X POST",
    `"$O2_URL${endpoint.value.replace("{token}", "$O2_TOKEN")}"`,
    '-H "Content-Type: application/json"',
    `-d '${JSON.stringify(examplePayload, null, 2)}'`,
  ].join(" \\\n  ");
  return example.value === "ci"
    ? `- name: ${JSON.stringify(t("settings.incidents.changes.ciStepName"))}\n  run: |\n${command
        .split("\n")
        .map((line) => `    ${line}`)
        .join("\n")}`
    : command;
});

const fieldNames = [
  "service",
  "kind",
  "summary",
  "_timestamp",
  "env, region",
  "ref, from_ref, url",
  "author",
  "rollback",
];
const meaningKeys = [
  "service",
  "kind",
  "summary",
  "timestamp",
  "scope",
  "refs",
  "author",
  "rollback",
] as const;
const fields = meaningKeys.map((key, index) => ({
  field: fieldNames[index],
  required: t(
    index < 3
      ? "settings.incidents.changes.required"
      : key === "scope"
        ? "settings.incidents.changes.requiredForCopy"
        : "settings.incidents.changes.optional",
  ),
  meaning: t(`settings.incidents.changes.meanings.${key}`),
}));
const fieldColumns: OTableColumnDef<(typeof fields)[number]>[] = [
  { id: "field", accessorKey: "field", header: t("settings.incidents.changes.field"), size: 145 },
  {
    id: "required",
    accessorKey: "required",
    header: t("settings.incidents.changes.required"),
    size: 130,
  },
  {
    id: "meaning",
    accessorKey: "meaning",
    header: t("settings.incidents.changes.meaning"),
    minSize: 180,
  },
];

function setExample(value: unknown) {
  if (value === "curl" || value === "ci") example.value = value;
}
function eventTime(at: number) {
  return formatReviewDate(at, timezone.value, t, "HH:mm");
}
function refresh() {
  void latest.refetch();
  if (latestEvent.value) void count.refetch();
  void catalog.refetch();
  void sources.refetch();
}

async function copy(value: string | undefined) {
  if (!value) return;
  error.value = undefined;
  try {
    await navigator.clipboard.writeText(value);
    notice.value = t("settings.incidents.changes.copied");
  } catch {
    error.value = t("settings.incidents.changes.copyError");
  }
}

async function rotateToken() {
  const id = credential.value?.id;
  if (!id || props.readOnly || rotate.isPending.value) return;
  if (
    !(await confirm({
      title: t("settings.incidents.changes.rotate"),
      message: t("settings.incidents.changes.rotateConfirm"),
      confirmLabel: t("settings.incidents.changes.rotate"),
      cancelLabel: t("common.cancel"),
    })) ||
    props.readOnly ||
    rotate.isPending.value ||
    credential.value?.id !== id
  )
    return;
  error.value = undefined;
  try {
    await rotate.mutateAsync(id);
    notice.value = t("settings.incidents.changes.rotated");
  } catch {
    error.value = t("settings.incidents.changes.rotateError");
  }
}

async function createToken() {
  if (props.readOnly || create.isPending.value || credential.value) return;
  error.value = undefined;
  try {
    await create.mutateAsync();
    notice.value = t("settings.incidents.changes.created");
  } catch {
    error.value = t("settings.incidents.changes.createError");
  }
}
</script>
