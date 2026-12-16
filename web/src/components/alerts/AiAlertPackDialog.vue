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

<!-- Alert names are not unique, so a rule already installed for the stream is skipped, not duplicated, unless its query is stale. -->
<template>
  <ODialog
    :open="open"
    size="lg"
    :title="t('aiAlertPack.title')"
    :sub-title="t('aiAlertPack.subtitle')"
    :primary-button-label="primaryLabel"
    :primary-button-disabled="!stream || loading || toInstall.length + toUpdate.length === 0"
    :primary-button-loading="installing"
    primary-button-data-test="ai-alert-pack-install"
    :secondary-button-label="t('common.cancel')"
    data-test="ai-alert-pack-dialog"
    @update:open="(v: boolean) => emit('update:open', v)"
    @click:primary="install"
    @click:secondary="emit('update:open', false)"
  >
    <div class="flex flex-col gap-3">
      <div class="grid grid-cols-2 gap-3 max-md:grid-cols-1">
        <OSelect
          v-model="stream"
          :options="streamOptions"
          :label="t('aiAlertPack.stream')"
          :loading="loading"
          data-test="ai-alert-pack-stream"
        />
        <OSelect
          v-model="destination"
          :options="destinationOptions"
          :label="t('aiAlertPack.destination')"
          :placeholder="t('aiAlertPack.noDestination')"
          :loading="loading"
          clearable
          data-test="ai-alert-pack-destination"
        />
      </div>
      <span
        v-if="!loading && !streams.length"
        class="text-compact text-text-secondary"
        data-test="ai-alert-pack-no-trace-stream"
      >
        {{ t("aiAlertPack.noTraceStream") }}
      </span>

      <section v-for="group in groups" :key="group.kind" class="flex flex-col gap-1">
        <span class="text-compact text-text-heading font-medium">{{ group.label }}</span>
        <div
          v-for="rule in group.rules"
          :key="rule.id"
          class="border-border-default flex items-center gap-3 border-b py-1.5 last:border-b-0"
          :data-test="`ai-alert-pack-rule-${rule.id}`"
        >
          <span class="text-compact text-text-body w-48 shrink-0">{{ t(rule.titleKey) }}</span>
          <span class="text-2xs text-text-secondary min-w-0 flex-1">{{ t(rule.whenKey) }}</span>
          <OBadge
            v-if="isOutdated(rule)"
            variant="warning-soft"
            size="sm"
            data-test="ai-alert-pack-rule-outdated"
          >
            {{ t("aiAlertPack.outdated") }}
          </OBadge>
          <OBadge
            v-else-if="isInstalled(rule)"
            variant="primary-soft"
            size="sm"
            data-test="ai-alert-pack-rule-installed"
          >
            {{ t("aiAlertPack.installed") }}
          </OBadge>
          <OBadge
            v-else
            :variant="readiness(rule) === 'ready' ? 'success-soft' : 'default-soft'"
            size="sm"
          >
            {{
              readiness(rule) === "ready"
                ? t("aiAlertPack.runsNow")
                : t(ruleWaitsKey(rule, stream, packContext))
            }}
          </OBadge>
        </div>
      </section>

      <span v-if="stream" class="text-2xs text-text-secondary" data-test="ai-alert-pack-summary">
        {{
          toInstall.length
            ? t(
                "aiAlertPack.summary",
                {
                  n: toInstall.length,
                  folder: AI_PACK_FOLDER,
                  waiting: AI_AGENTS_PACK.length - ready.length,
                },
                toInstall.length,
              )
            : t("aiAlertPack.nothingToAdd", {
                waiting: AI_AGENTS_PACK.length - ready.length,
              })
        }}
        <template v-if="toInstall.length && skipped">
          {{ t("aiAlertPack.skipped", { n: skipped }, skipped) }}
        </template>
      </span>
    </div>
  </ODialog>
</template>

<script lang="ts" setup>
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import useStreams from "@/composables/useStreams";
import {
  busiestAgentStream,
  lastTrafficByStream,
} from "@/enterprise/composables/useLlmTraceStreams";
import destinationService from "@/services/alert_destination";
import { errorMessage } from "@/services/alert_calibration";
import alertsService from "@/services/alerts";
import { createFolderByType, getFoldersListByType } from "@/utils/commons";
import { queryClient } from "@/composables/query/queryClient";
import { scoreConfigsQuery } from "@/services/online-evals.service.queries";
import type { ScoreConfig } from "@/services/online-evals.service";
import { scoreDropRules } from "@/enterprise/components/onlineEvals/utils/scoreDropRules";
import {
  AI_AGENTS_PACK,
  AI_PACK_FOLDER,
  aiPackAlertPayload,
  packAlertName,
  ruleReadiness,
  ruleWaitsKey,
  streamKey,
  type AiPackContext,
  type AiPackRule,
  type ScoreDropRule,
} from "@/utils/alerts/aiAgentsPack";

const props = defineProps<{ open: boolean; defaultStream?: string }>();
const emit = defineEmits<{
  (e: "update:open", value: boolean): void;
  (e: "installed", count: number): void;
}>();

const { t } = useI18nTyped();
const store = useStore();
const { getStreams } = useStreams(t);

const loading = ref(false);
const installing = ref(false);
const streams = ref<string[]>([]);
const destinations = ref<string[]>([]);
// `_`-prefixed streams included: the evaluator's rules read `_llm_scores` and `_evaluator`.
const existingStreams = ref<Set<string>>(new Set());
const stream = ref("");
const destination = ref<string | null>(null);

const streamOptions = computed(() => streams.value.map((s) => ({ value: s, label: raw(s) })));
const destinationOptions = computed(() =>
  destinations.value.map((d) => ({ value: d, label: raw(d) })),
);
// Score drop is built from the score configs' healthy rules, read when the dialog opens.
const scoreRules = ref<ScoreDropRule[]>([]);
const packContext = computed<AiPackContext>(() => ({ scoreRules: scoreRules.value }));
const readiness = (rule: AiPackRule) =>
  ruleReadiness(rule, stream.value, existingStreams.value, packContext.value);
const ready = computed(() => AI_AGENTS_PACK.filter((r) => readiness(r) === "ready"));

interface InstalledAlert {
  id: string;
  folderId: string;
  sql: string;
}
// Exact because a rule's alert is named for the stream it was installed for (packAlertName).
const installedAlerts = ref<Map<string, InstalledAlert>>(new Map());
const alertKey = (streamName: string, name: string) => `${streamName}/${name}`;
function ruleAlertKey(rule: AiPackRule): string | null {
  if (!rule.spec || !stream.value) return null;
  const spec = rule.spec(stream.value, packContext.value);
  return alertKey(spec.streamName, packAlertName(spec, stream.value));
}
function installedAlert(rule: AiPackRule): InstalledAlert | undefined {
  const key = ruleAlertKey(rule);
  return key === null ? undefined : installedAlerts.value.get(key);
}
const isInstalled = (rule: AiPackRule) => installedAlert(rule) !== undefined;
// Only rules built from the score configs drift on their own; a static rule's SQL differs only when its owner edited it.
function isOutdated(rule: AiPackRule): boolean {
  const alert = installedAlert(rule);
  if (!alert?.id || !rule.needsScoreRules || readiness(rule) !== "ready") return false;
  return alert.sql !== rule.spec!(stream.value, packContext.value).sql;
}
const toInstall = computed(() => ready.value.filter((r) => !isInstalled(r)));
const toUpdate = computed(() => ready.value.filter(isOutdated));
const skipped = computed(() => ready.value.length - toInstall.value.length - toUpdate.value.length);
const primaryLabel = computed(() => {
  const n = toInstall.value.length;
  const m = toUpdate.value.length;
  if (n && m) return t("aiAlertPack.installAndUpdate", { n, m });
  if (m) return t("aiAlertPack.update", { n: m }, m);
  return n ? t("aiAlertPack.install", { n }, n) : t("aiAlertPack.allInstalled");
});

type ListedAlert = {
  alert_id?: string;
  folder_id?: string;
  stream_name: string;
  name: string;
  condition?: { sql?: string | null } | null;
};

// Every pack alert is named ai_*; one listing covers every stream and folder.
async function loadInstalled(): Promise<Map<string, InstalledAlert>> {
  const res: { data?: { list?: ListedAlert[] } } = await alertsService.listByFolderId(
    1,
    1000,
    "name",
    false,
    "",
    org(),
    undefined,
    "ai_",
  );
  return new Map(
    (res?.data?.list ?? []).map((a) => [
      alertKey(a.stream_name, a.name),
      { id: a.alert_id ?? "", folderId: a.folder_id ?? "", sql: a.condition?.sql ?? "" },
    ]),
  );
}
const groups = computed(() => [
  {
    kind: "rule",
    label: t("aiAlertPack.reliabilityRules"),
    rules: AI_AGENTS_PACK.filter((r) => r.kind === "rule"),
  },
  {
    kind: "template",
    label: t("aiAlertPack.templates"),
    rules: AI_AGENTS_PACK.filter((r) => r.kind === "template"),
  },
]);

const org = () => store.state.selectedOrganization?.identifier ?? "";

type StreamItem = {
  name: string;
  settings?: { is_llm_stream?: boolean };
  stats?: { doc_time_max?: number };
};
const streamList = (res: unknown): StreamItem[] =>
  res && typeof res === "object" && "list" in res && Array.isArray(res.list) ? res.list : [];

async function load() {
  loading.value = true;
  try {
    const [traceStreams, logStreams, dest, installed, configs] = await Promise.all([
      getStreams("traces", false, false),
      getStreams("logs", false, false).catch(() => ({ list: [] })),
      destinationService
        .list({
          org_identifier: org(),
          page_num: 1,
          page_size: 100000,
          sort_by: "name",
          desc: false,
          module: "alert",
        })
        .catch(() => ({ data: [] })),
      // Unknown on a failed listing, so nothing is marked.
      loadInstalled().catch(() => new Map<string, InstalledAlert>()),
      // No configs (or no evals on this edition) leaves Score drop waiting, not failing.
      queryClient.fetchQuery(scoreConfigsQuery(org())).catch(() => [] as ScoreConfig[]),
    ]);
    installedAlerts.value = installed;
    scoreRules.value = scoreDropRules(configs);
    const traceList = streamList(traceStreams);
    const logList = streamList(logStreams);
    const llmStreams = traceList.filter(
      (s) => s?.settings?.is_llm_stream !== false && !s.name.startsWith("_"),
    );
    streams.value = llmStreams.map((s) => s.name);
    existingStreams.value = new Set([
      ...traceList.map((s) => streamKey("traces", s.name)),
      ...logList.map((s) => streamKey("logs", s.name)),
    ]);
    destinations.value = (Array.isArray((dest as any)?.data) ? (dest as any).data : [])
      .map((d: { name?: string }) => d?.name)
      .filter((n: unknown): n is string => typeof n === "string" && n !== "");
    destination.value = destinations.value[0] ?? null;
    if (props.defaultStream && streams.value.includes(props.defaultStream)) {
      stream.value = props.defaultStream;
    } else {
      const before = stream.value;
      const busiest = await busiestAgentStream(
        org(),
        streams.value,
        lastTrafficByStream(llmStreams),
      );
      // The options are live during the lookup, so a pick made meanwhile wins over the default.
      if (stream.value === before || !streams.value.includes(stream.value)) stream.value = busiest;
    }
  } finally {
    loading.value = false;
  }
}

async function packFolderId(): Promise<string> {
  const folders: Array<{ folderId: string; name: string }> =
    (await getFoldersListByType(store, "alerts")) ?? [];
  const found = folders.find((f) => f.name === AI_PACK_FOLDER);
  if (found) return found.folderId;
  const created: any = await createFolderByType(
    store,
    { name: AI_PACK_FOLDER, description: t("aiAlertPack.folderDescription") },
    "alerts",
  );
  return created?.data?.folderId ?? "default";
}

// Rewrites only the query, so the owner's destination, schedule and folder stay as they set them.
async function updateSql(key: string, sql: string) {
  const alert = installedAlerts.value.get(key)!;
  const stored = (await alertsService.get_by_alert_id(org(), alert.id, alert.folderId)).data;
  await alertsService.update_by_alert_id(
    org(),
    {
      ...stored,
      id: alert.id,
      query_condition: { ...stored?.query_condition, sql },
      last_edited_by: store.state.userInfo?.email ?? "",
    },
    alert.folderId,
  );
  installedAlerts.value = new Map(installedAlerts.value).set(key, { ...alert, sql });
}

async function install() {
  if (!stream.value) return;
  installing.value = true;
  let installed = 0;
  let updated = 0;
  const failed: string[] = [];
  try {
    for (const rule of toUpdate.value) {
      try {
        await updateSql(ruleAlertKey(rule)!, rule.spec!(stream.value, packContext.value).sql);
        updated++;
      } catch (e) {
        const reason = errorMessage(e);
        failed.push(reason ? `${t(rule.titleKey)} (${reason})` : t(rule.titleKey));
      }
    }
    const folderId = toInstall.value.length ? await packFolderId() : "";
    for (const rule of toInstall.value) {
      const spec = rule.spec!(stream.value, packContext.value);
      const payload = aiPackAlertPayload(rule.id, spec, {
        stream: stream.value,
        folderId,
        destination: destination.value ?? "",
        owner: store.state.userInfo?.email ?? "",
        timezone: store.state.timezone || "UTC",
      });
      try {
        await alertsService.create_by_alert_id(org(), payload, folderId);
        installed++;
        // Mark it now, so a retry after a partial install skips it.
        installedAlerts.value = new Map(installedAlerts.value).set(
          alertKey(spec.streamName, packAlertName(spec, stream.value)),
          { id: "", folderId, sql: spec.sql },
        );
      } catch (e) {
        // Name the server's reason (e.g. "Stream _evaluator not found").
        const reason = errorMessage(e);
        failed.push(reason ? `${t(rule.titleKey)} (${reason})` : t(rule.titleKey));
      }
    }
  } catch (e) {
    // The folder could not be found or created: nothing below it ran. Keep the dialog open.
    console.error("AI alert pack install error:", e);
    toast({
      variant: "error",
      message: t("aiAlertPack.installFailed", { reason: errorMessage(e) || String(e) }),
    });
    return;
  } finally {
    installing.value = false;
  }
  toast({
    variant: failed.length ? "warning" : "success",
    message: failed.length
      ? t("aiAlertPack.installedSome", { n: installed, failed: failed.join(", ") }, installed)
      : installed
        ? t("aiAlertPack.installedAll", { n: installed, folder: AI_PACK_FOLDER }, installed)
        : t("aiAlertPack.updatedAll", { n: updated }, updated),
  });
  if (installed) emit("installed", installed);
  if (!failed.length) emit("update:open", false);
}

watch(
  () => props.open,
  (open) => {
    if (open) void load();
  },
  { immediate: true },
);
</script>
