<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- A rule that applies to your data but is not installed is coverage already paid for in ingestion. -->
<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import analytics from "@/services/product_analytics";
import { useStore } from "vuex";
import { useRoute, useRouter } from "vue-router";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import SecurityNotices, { type SecurityNotice } from "@/components/security/SecurityNotices.vue";
import SecurityAccessLock from "@/components/security/SecurityAccessLock.vue";
import { failedRequests, viewDenial, type AccessDenial } from "@/composables/useAccessStore";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import SecurityBulkInstallDialog, {
  type BulkRule,
  type BulkStream,
} from "@/components/security/SecurityBulkInstallDialog.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import {
  readBulkRecord,
  restoreTargets,
  writeBulkRecord,
  type BulkInstallRecord,
} from "@/composables/security/useBulkInstallQueue";
import type { BulkSettings, BulkTarget } from "@/utils/security/bulkInstall";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import SecurityRecordDrawer, {
  type RecordFact,
  type RecordTab,
} from "@/components/security/SecurityRecordDrawer.vue";
import SecurityKeyValues, { type KeyValueRow } from "@/components/security/SecurityKeyValues.vue";
import SecurityContentUpdateDialog, {
  type ContentUpdateTarget,
} from "@/components/security/SecurityContentUpdateDialog.vue";
import streamService from "@/services/stream";
import { useSiemDetections } from "@/composables/security/useSiemDetections";
import {
  forbiddenReason,
  isForbiddenError,
  useSecurityAccess,
} from "@/composables/security/useSecurityAccess";
import { useQueries, useQuery } from "@tanstack/vue-query";
import { blockedReason, caveat } from "@/utils/security/compileText";
import type { CatalogRule } from "@/services/securitySigma";
import { sigmaCatalogQuery, sigmaCompileQuery } from "@/services/securitySigma.queries";
import { sigmaLogsourceLabel, type SourceType } from "@/services/securitySources";
import {
  fetchSecuritySources,
  fetchSourceMatch,
  sourceTypesQuery,
} from "@/services/securitySources.queries";
import { ocsfClass } from "@/utils/security/ocsf";
import { displayOrder, positionOf, stepRow, type NavTable } from "@/utils/security/recordNav";
import { normalizeTactic, techniqueUrl } from "@/utils/security/mitre";
import {
  loadRunnableSeen,
  newlyRunnable,
  saveRunnableSeen,
  syncRunnableSeen,
  type RunnableSeen,
} from "@/utils/security/runnableSeen";
import {
  groupByLogsource,
  installedBySigmaId,
  installedStreamsBySigmaId,
  logsourceKey,
  matchedRunnable,
  notInstalledOn,
  isPartlyInstalled,
  rulesForSource,
  streamsBySource,
  ruleCounts as countRules,
  ruleStreams,
  DETECTED_RAIL,
  checksByRule,
  contentBadge,
  forkDetectionName,
  installedVersionOf,
  needsReview,
  type ContentBadge,
  type StreamCheck,
  type StreamSchema,
} from "@/utils/security/content";
import {
  SEVERITY_TONES,
  severityRailColor,
  severityTagValue,
  toneLabelKey,
  toneOfSigmaLevel,
  type SeverityTone,
} from "@/utils/security/severity";
import { matchesAnyKey } from "@/utils/filterKeys";
import { watchPaletteOption } from "@/utils/paletteIntent";

const { t, te } = useI18nTyped();
const translatedOr = (key: string, fallback: string) => (te(key) ? t(key) : raw(fallback));
const store = useStore();
const route = useRoute();
const router = useRouter();
const orgId = computed(() => store.state.selectedOrganization?.identifier ?? "");
// Installing a rule creates a detection, which is authoring; browsing and previews only read.
const { canAuthor } = useSecurityAccess();

type ContentTab = "rules" | "sources";
const tab = ref<ContentTab>(route.query.tab === "sources" ? "sources" : "rules");
watch(tab, (value) => router.replace({ query: { ...route.query, tab: value } }));
// A Command K pick of the other tab changes only the URL while this page stays mounted.
watchPaletteOption(
  router,
  () => route.query,
  "tab",
  (value) => {
    tab.value = value === "sources" ? "sources" : "rules";
  },
  { routeName: () => route.name },
);

const {
  rows: alertRows,
  siemRows,
  loading: rulesLoading,
  error: rulesError,
  forbidden: rulesForbidden,
  failure: rulesFailure,
  load: loadDetections,
} = useSiemDetections();
const streams = ref<(StreamSchema & { fieldTypes: Record<string, string> })[]>([]);
const streamsLoading = ref(false);
const streamsError = ref("");
/** The stream list was refused; without it no rule can be matched to the org's data. */
const streamsRefusal = shallowRef<unknown>(null);
let streamsSeq = 0;
// Both reads decide what every row says, so a refusal of either locks the lists instead of showing them wrong.
const accessDenials = computed<AccessDenial[]>(() => [
  ...(streamsRefusal.value
    ? [viewDenial("streams", "list", failedRequests(streamsRefusal.value))]
    : []),
  ...(rulesForbidden.value
    ? [viewDenial("alerts", "list", failedRequests(rulesFailure.value))]
    : []),
]);

const notices = computed<SecurityNotice[]>(() => {
  const out: SecurityNotice[] = [];
  if (streamsError.value) {
    out.push({
      key: "streams-error",
      tone: "error",
      text: streamsError.value,
      dataTest: "security-content-streams-error",
    });
  }
  if (catalogQuery.error.value) {
    out.push({
      key: "catalog-error",
      tone: "error",
      text: t("siem.content.catalogError", { reason: catalogQuery.error.value.message }),
      dataTest: "security-content-catalog-error",
    });
  }
  if (reviewing.value) {
    const { stream, keys } = reviewing.value;
    out.push({
      key: "reviewing-new",
      tone: "info",
      text: t("siem.content.reviewingNewRules", { n: keys.length, stream }, keys.length),
      actionLabel: t("siem.content.showAllRules"),
      onAction: () => (reviewing.value = null),
      dataTest: "security-content-reviewing-new",
    });
  }
  for (const [stream, keys] of newByStream.value) {
    out.push({
      key: `new-rules-${stream}`,
      tone: "info",
      text: t("siem.content.newRulesAvailable", { n: keys.length, stream }, keys.length),
      actionLabel: t("siem.content.reviewNewRules"),
      onAction: () => reviewNewRules(stream),
      dataTest: `security-content-new-rules-${stream}`,
    });
  }
  // Without the rule list every rule would read as "not installed", so the gap is said.
  if (rulesError.value) {
    out.push({
      key: "rules-error",
      tone: "error",
      text: t("siem.overview.rulesError", { reason: rulesError.value }),
      dataTest: "security-content-rules-error",
    });
  }
  return out;
});

async function loadStreams() {
  const mine = ++streamsSeq;
  streamsLoading.value = true;
  streamsError.value = "";
  streamsRefusal.value = null;
  try {
    // One request carries every stream's schema, which is all identification needs.
    const res = await streamService.nameList(orgId.value, "logs", true);
    if (mine !== streamsSeq) return;
    const org = orgId.value;
    // A stream's stored type (classified from its rows, chosen by hand, or set by a pack) decides which rules apply.
    const listing = await fetchSecuritySources(org).catch(() => null);
    const storedType = new Map(
      (listing?.streams ?? [])
        .filter((row) => row.source_type)
        .map((row) => [row.name, row.source_type]),
    );
    const list = await Promise.all(
      (res.data?.list ?? []).map(async (s: any) => {
        const fields: string[] = (s.schema ?? []).map((f: any) => String(f.name));
        // Types travel with the fields so a bulk install compiles exactly as the dialog does.
        const fieldTypes: Record<string, string> = Object.fromEntries(
          (s.schema ?? [])
            .filter((f: any) => f.type)
            .map((f: any) => [String(f.name), String(f.type)]),
        );
        const stored = storedType.get(String(s.name));
        const match =
          !stored && fields.length ? await fetchSourceMatch(org, fields).catch(() => null) : null;
        return {
          name: String(s.name),
          fields,
          fieldTypes,
          sourceId: stored ?? match?.classification?.source.id ?? null,
        };
      }),
    );
    if (mine !== streamsSeq) return;
    streams.value = list;
  } catch (e: any) {
    if (mine !== streamsSeq) return;
    streams.value = [];
    if (isForbiddenError(e)) streamsRefusal.value = e;
    else
      streamsError.value =
        e?.response?.data?.message ?? e?.message ?? t("siem.content.streamsError");
  } finally {
    if (mine === streamsSeq) streamsLoading.value = false;
  }
}

const sourceTypesResult = useQuery(() => ({
  ...sourceTypesQuery(orgId.value),
  enabled: !!orgId.value,
}));
const sourceTypes = computed<SourceType[]>(() => sourceTypesResult.data.value ?? []);

const catalogQuery = useQuery(() => ({
  ...sigmaCatalogQuery(orgId.value),
  enabled: !!orgId.value,
}));

function refresh() {
  void loadDetections(orgId.value);
  void loadStreams();
  void catalogQuery.refetch();
}
onMounted(refresh);
watch(orgId, refresh);

const catalog = computed<CatalogRule[]>(() => catalogQuery.data.value?.rules ?? []);
const installed = computed(() => installedBySigmaId(siemRows.value));
/** Deprecated rules are never offered, but stay listed while a detection still runs one. */
const deprecatedInstalled = computed<CatalogRule[]>(() =>
  (catalogQuery.data.value?.deprecated ?? []).filter((r) => installed.value.has(r.id ?? "")),
);
const installedStreams = computed(() => installedStreamsBySigmaId(siemRows.value));
const bySource = computed(() => streamsBySource(streams.value));
const fieldsByStream = computed(() => new Map(streams.value.map((s) => [s.name, s.fields])));
/** Installed state is only trustworthy once the alert list has loaded. */
const installPending = computed(() => rulesLoading.value || !!rulesError.value);

interface RuleRow {
  id: string;
  title: string;
  tone: SeverityTone;
  logsource: string;
  techniques: string[];
  status: string;
  streams: string[];
  /** Matching streams the rule actually compiles on. */
  runnable: string[];
  /** Of those, the streams of a source the rule was written for; only these make it ready. */
  matched: string[];
  /** Matched streams no detection runs the rule on yet, so a two-stream rule stays ready after one. */
  pending: string[];
  checks: StreamCheck[];
  /** Why the rule cannot run on any matching stream yet, from the first stream's compile. */
  blocked: I18nText;
  installed: boolean;
  /** Its detections' standing against the shipped content, when one needs a look. */
  badge: ContentBadge | null;
  rule: CatalogRule;
}

/** Each matched stream's pack compiled on the server, once per (source, stream). */
const streamTargets = computed(() =>
  [...bySource.value].flatMap(([sourceId, names]) => {
    const source = sourceTypes.value.find((s) => s.id === sourceId);
    return source ? names.map((stream) => ({ source, stream })) : [];
  }),
);
const streamCompiles = useQueries({
  queries: computed(() =>
    streamTargets.value.map(({ source, stream }) =>
      sigmaCompileQuery(orgId.value, {
        source_type: source.id,
        stream,
        fields: fieldsByStream.value.get(stream) ?? [],
        // The page reads only runnability; a rule's SQL is compiled when it is installed.
        summary: true,
      }),
    ),
  ),
});
const checksLoading = computed(() => streamCompiles.value.some((q) => q.isPending));
const checks = computed(() =>
  checksByRule(
    streamTargets.value.map((target, i) => ({
      ...target,
      applicable: streamCompiles.value[i]?.data?.applicable ?? [],
    })),
  ),
);

/** Rule keys each compiled stream can run now; a stream still compiling is left out. */
const runnableByStream = computed(() => {
  const map = new Map<string, string[]>();
  streamTargets.value.forEach(({ stream }, i) => {
    const applicable = streamCompiles.value[i]?.data?.applicable;
    if (applicable)
      map.set(
        stream,
        applicable.filter((a) => a.compiled.runnable).map((a) => a.key),
      );
  });
  return map;
});

const seenRunnable = ref<RunnableSeen>({});
watch(orgId, (org) => (seenRunnable.value = org ? loadRunnableSeen(org) : {}), {
  immediate: true,
});
// A schema change refetches the compile, so a rule that just became runnable is counted against the last look.
watch(runnableByStream, (current) => {
  if (!orgId.value || !current.size) return;
  const next = syncRunnableSeen(seenRunnable.value, current);
  if (JSON.stringify(next) === JSON.stringify(seenRunnable.value)) return;
  seenRunnable.value = next;
  saveRunnableSeen(orgId.value, next);
});

/** Per rule key, the streams a detection already runs it on. */
const installedOnByKey = computed(
  () =>
    new Map(
      catalog.value.flatMap((r) => {
        const streams = installedStreams.value.get(r.id ?? "");
        return streams ? [[r.key, streams] as const] : [];
      }),
    ),
);
/** Per stream, the not-yet-installed rules that became runnable since the stream was last reviewed. */
const newByStream = computed(() => {
  const map = new Map<string, string[]>();
  if (installPending.value) return map;
  for (const [stream, keys] of runnableByStream.value) {
    const fresh = newlyRunnable(seenRunnable.value[stream], keys).filter(
      (key) => !installedOnByKey.value.get(key)?.has(stream),
    );
    if (fresh.length) map.set(stream, fresh);
  }
  return map;
});

const reviewing = ref<{ stream: string; keys: string[] } | null>(null);
function reviewNewRules(stream: string) {
  const keys = newByStream.value.get(stream) ?? [];
  reviewing.value = { stream, keys };
  tab.value = "rules";
  const next = { ...seenRunnable.value, [stream]: runnableByStream.value.get(stream) ?? [] };
  seenRunnable.value = next;
  saveRunnableSeen(orgId.value, next);
}

const ruleRows = computed<RuleRow[]>(() =>
  [...catalog.value, ...deprecatedInstalled.value].map((rule) => {
    // A deprecated rule is shown for its detections only, so it is never ready to install.
    const ruleChecks = rule.deprecated ? [] : (checks.value.get(rule.key) ?? []);
    const matched = matchedRunnable(rule, ruleChecks);
    return {
      id: rule.key,
      title: rule.title,
      tone: toneOfSigmaLevel(rule.level),
      logsource: logsourceKey(rule),
      techniques: rule.techniques,
      status: rule.status ?? "",
      streams: ruleStreams(rule, bySource.value, ruleChecks),
      runnable: ruleChecks.filter((c) => c.compiled.runnable).map((c) => c.stream),
      matched,
      pending: notInstalledOn(matched, installedStreams.value.get(rule.id ?? "")),
      checks: ruleChecks,
      blocked: ruleChecks[0] ? blockedReason(ruleChecks[0].compiled) : raw(""),
      installed: installed.value.has(rule.id ?? ""),
      badge: contentBadge(installed.value.get(rule.id ?? "") ?? [], rule.version),
      rule,
    };
  }),
);

/** Applies to your data and would run there, on a stream no detection runs it on yet. */
const isReady = (r: RuleRow) => r.pending.length > 0 && !installPending.value;

type RuleFacet = "ready" | "installed" | "applies";
const ruleFacets = ref<RuleFacet[]>([]);
const matchesRuleFacet = (r: RuleRow, key: RuleFacet) =>
  key === "ready" ? isReady(r) : key === "installed" ? r.installed : r.streams.length > 0;
const ruleSearch = ref("");
const ruleLevel = ref<string | null>(null);
const logsourceFilter = ref<string | null>(null);

const ruleCounts = computed(() => {
  const counts = countRules(ruleRows.value);
  return { ...counts, ready: installPending.value ? 0 : counts.ready };
});

const filteredRules = computed(() => {
  const needle = ruleSearch.value.trim().toLowerCase();
  const reviewKeys = reviewing.value ? new Set(reviewing.value.keys) : null;
  return ruleRows.value.filter((r) => {
    if (reviewKeys && !reviewKeys.has(r.id)) return false;
    if (!matchesAnyKey(ruleFacets.value, r, matchesRuleFacet)) return false;
    if (ruleLevel.value && r.tone !== ruleLevel.value) return false;
    if (logsourceFilter.value && r.logsource !== logsourceFilter.value) return false;
    if (!needle) return true;
    return (
      r.title.toLowerCase().includes(needle) ||
      r.logsource.toLowerCase().includes(needle) ||
      r.techniques.some((tech) => tech.toLowerCase().includes(needle))
    );
  });
});

const ruleFiltersActive = computed(
  () =>
    !!ruleSearch.value ||
    !!ruleLevel.value ||
    ruleFacets.value.length > 0 ||
    !!logsourceFilter.value ||
    !!reviewing.value,
);
function clearRuleFilters() {
  reviewing.value = null;
  ruleSearch.value = "";
  ruleLevel.value = null;
  ruleFacets.value = [];
  logsourceFilter.value = null;
}

const ruleStats = computed<StatItem[]>(() => [
  {
    key: "ready",
    label: t("siem.content.stat.ready"),
    sub: t("siem.content.stat.readyHint"),
    subIcon: "info-outline",
    value:
      streamsLoading.value || installPending.value || checksLoading.value
        ? "—"
        : ruleCounts.value.ready,
    icon: "lightbulb",
    tone: "warning",
    max: ruleRows.value.length,
    dataTest: "security-content-stat-ready",
  },
  {
    key: "installed",
    label: t("siem.content.stat.installed"),
    value: installPending.value ? "—" : ruleCounts.value.installed,
    icon: "verified-user",
    tone: "success",
    max: ruleRows.value.length,
    dataTest: "security-content-stat-installed",
  },
  {
    key: "applies",
    label: t("siem.content.stat.applies"),
    sub: t("siem.content.stat.appliesHint"),
    subIcon: "info-outline",
    value: streamsLoading.value ? "—" : ruleCounts.value.applies,
    icon: "database",
    tone: "primary",
    max: ruleRows.value.length,
    dataTest: "security-content-stat-applies",
  },
  {
    key: "all",
    label: t("siem.content.stat.allRules"),
    value: ruleRows.value.length,
    icon: "menu-book",
    tone: "neutral",
    dataTest: "security-content-stat-all",
  },
]);

const selectedRuleIds = ref<string[]>([]);
const bulkOpen = ref(false);
const canBulkInstall = (row: RuleRow) =>
  canAuthor.value && !installPending.value && row.runnable.length > 0;
const bulkRules = computed<BulkRule[]>(() =>
  ruleRows.value
    .filter((r) => selectedRuleIds.value.includes(r.id) && canBulkInstall(r))
    .map((r) => {
      // A rule already on some streams installs on the rest; one on every stream is reinstalled.
      const rest = notInstalledOn(r.runnable, installedStreams.value.get(r.rule.id ?? ""));
      return { rule: r.rule, runnable: rest.length ? rest : r.runnable };
    }),
);
const bulkStreams = computed(
  () =>
    new Map<string, BulkStream>(
      streams.value.map((s) => [
        s.name,
        { fields: s.fields, fieldTypes: s.fieldTypes, sourceId: s.sourceId },
      ]),
    ),
);
const existingNames = computed(() => alertRows.value.map((r) => String(r.alert.name ?? "")));
/** The rules shown that run on a stream of yours no detection runs them on yet. */
function selectRunnable() {
  selectedRuleIds.value = filteredRules.value.filter(isReady).map((r) => r.id);
}
/** An install a closed tab left unfinished, offered again until resumed or discarded. */
const unfinished = ref<BulkInstallRecord | null>(null);
const recordScope = computed(() => ({
  org: orgId.value,
  user: String(store.state.userInfo?.email ?? ""),
}));
watch(recordScope, (scope) => (unfinished.value = readBulkRecord(scope)), { immediate: true });
const resumeBatch = shallowRef<{ targets: BulkTarget[]; settings: BulkSettings } | null>(null);
const resumeReady = computed(
  () => !!catalog.value.length && !streamsLoading.value && !installPending.value,
);
function resumeInstall() {
  const record = unfinished.value;
  if (!record) return;
  const targets = restoreTargets(record.pending, catalog.value, bulkStreams.value);
  unfinished.value = null;
  if (!targets.length) {
    writeBulkRecord(recordScope.value, null);
    return;
  }
  resumeBatch.value = { targets, settings: record.settings };
  bulkOpen.value = true;
}
function discardInstall() {
  writeBulkRecord(recordScope.value, null);
  unfinished.value = null;
}
watch(bulkOpen, (open) => {
  if (!open) resumeBatch.value = null;
});

function onBulkDone(n: number) {
  selectedRuleIds.value = [];
  if (n) toast({ variant: "success", message: t("siem.content.bulk.done", { n }, n) });
  void loadDetections(orgId.value);
}

const logsourceGroups = computed(() => groupByLogsource(catalog.value));
const levelOptions = computed(() =>
  SEVERITY_TONES.map((tone) => ({ label: t(toneLabelKey(tone)), value: tone })),
);

const ruleColumns = computed<OTableColumnDef<RuleRow>[]>(() => [
  { id: "severity", header: t("siem.common.severity"), accessorKey: "tone", size: 110 },
  {
    id: "title",
    header: t("siem.content.column.rule"),
    accessorKey: "title",
    size: 340,
    minSize: 220,
    meta: { isName: true },
    sortable: true,
  },
  {
    id: "logsource",
    header: t("siem.content.column.logsource"),
    accessorKey: "logsource",
    size: 200,
    hideable: true,
    sortable: true,
  },
  {
    id: "techniques",
    header: t("siem.common.mitre"),
    accessorKey: "techniques",
    size: 170,
    hideable: true,
  },
  {
    id: "status",
    header: t("siem.content.column.status"),
    accessorKey: "status",
    size: 110,
    hideable: true,
  },
  { id: "streams", header: t("siem.content.column.yourData"), accessorKey: "streams", size: 150 },
  {
    id: "installed",
    header: t("siem.content.column.installed"),
    accessorKey: "installed",
    size: 130,
  },
]);

interface SourceRow {
  id: string;
  label: string;
  vendor: string;
  ocsf: string;
  logsource: string;
  rules: number;
  streams: string[];
  telemetryOnly: boolean;
  source: SourceType;
}

const sourceRows = computed<SourceRow[]>(() =>
  sourceTypes.value.map((source) => ({
    id: source.id,
    label: source.label,
    vendor: source.vendor,
    ocsf: ocsfClass(source.ocsfClass)?.name ?? String(source.ocsfClass || "—"),
    logsource: sigmaLogsourceLabel(source.sigma) || "—",
    rules: rulesForSource(source, catalog.value).length,
    streams: bySource.value.get(source.id) ?? [],
    telemetryOnly: !!source.telemetryOnly,
    source,
  })),
);

const sourceFacet = ref<"detected" | null>(null);
const sourceSearch = ref("");
const filteredSources = computed(() => {
  const needle = sourceSearch.value.trim().toLowerCase();
  return sourceRows.value.filter((r) => {
    if (sourceFacet.value === "detected" && !r.streams.length) return false;
    if (!needle) return true;
    return (
      r.label.toLowerCase().includes(needle) ||
      r.vendor.toLowerCase().includes(needle) ||
      r.logsource.toLowerCase().includes(needle)
    );
  });
});

const sourceStats = computed<StatItem[]>(() => [
  {
    key: "detected",
    label: t("siem.content.stat.detected"),
    value: streamsLoading.value ? "—" : sourceRows.value.filter((r) => r.streams.length).length,
    icon: "database",
    tone: "success",
    max: sourceRows.value.length,
    dataTest: "security-content-stat-detected",
  },
  {
    key: "all",
    label: t("siem.content.stat.supported"),
    value: sourceRows.value.length,
    icon: "category",
    tone: "neutral",
    dataTest: "security-content-stat-supported",
  },
]);

const sourceColumns = computed<OTableColumnDef<SourceRow>[]>(() => [
  {
    id: "label",
    header: t("siem.content.column.source"),
    accessorKey: "label",
    meta: { isName: true },
    sortable: true,
  },
  {
    id: "vendor",
    header: t("siem.content.column.vendor"),
    accessorKey: "vendor",
    size: 180,
    hideable: true,
    sortable: true,
  },
  {
    id: "ocsf",
    header: t("siem.content.column.ocsf"),
    accessorKey: "ocsf",
    size: 190,
    hideable: true,
  },
  {
    id: "logsource",
    header: t("siem.content.column.logsource"),
    accessorKey: "logsource",
    size: 230,
    hideable: true,
  },
  {
    id: "rules",
    header: t("siem.content.column.rules"),
    accessorKey: "rules",
    size: 90,
    meta: { align: "right" },
    sortable: true,
  },
  {
    id: "streams",
    header: t("siem.content.column.yourStreams"),
    accessorKey: "streams",
    size: 200,
  },
]);

const openRuleId = ref<string | null>(route.query.rule ? String(route.query.rule) : null);
const openSourceId = ref<string | null>(route.query.source ? String(route.query.source) : null);
const ruleTab = ref("overview");
const sourceTab = ref("streams");

const openRule = computed(() => ruleRows.value.find((r) => r.id === openRuleId.value) ?? null);
const openSource = computed(
  () => sourceRows.value.find((r) => r.id === openSourceId.value) ?? null,
);
// Prev/next walk the list the drawer was opened from, in the order it is displayed.
const rulesTable = ref<{ table: NavTable<RuleRow> } | null>(null);
const sourcesTable = ref<{ table: NavTable<SourceRow> } | null>(null);
/** Set when a rule was opened from a source drawer; its rules are the list. */
const ruleContextSource = ref<string | null>(null);
const ruleIndex = ref<number | null>(null);
const sourceIndex = ref<number | null>(null);

const contextRuleIds = computed(() => {
  const source = sourceTypes.value.find((s) => s.id === ruleContextSource.value);
  return source ? rulesForSource(source, catalog.value).map((r) => r.key) : null;
});
const ruleTotal = computed(() => contextRuleIds.value?.length ?? filteredRules.value.length);

function syncIndexes() {
  const ids = contextRuleIds.value;
  ruleIndex.value = ids
    ? positionOf(ids, (id) => id === openRuleId.value)
    : positionOf(
        displayOrder(rulesTable.value?.table, filteredRules.value),
        (r) => r.id === openRuleId.value,
      );
  sourceIndex.value = positionOf(
    displayOrder(sourcesTable.value?.table, filteredSources.value),
    (r) => r.id === openSourceId.value,
  );
}
watch([filteredRules, filteredSources, openRuleId, openSourceId, contextRuleIds], () =>
  nextTick(syncIndexes),
);

function showRule(id: string | null, fromSource: string | null = null) {
  if (id && !openRuleId.value && !openSourceId.value)
    analytics.track("security_detail_opened", { view: "content_rule" });
  ruleContextSource.value = id ? fromSource : null;
  openSourceId.value = null;
  openRuleId.value = id;
  const { rule: _r, source: _s, ...rest } = route.query;
  router.replace({ query: id ? { ...rest, rule: id } : rest });
}
/** A rule opened from the source drawer steps through that source's rules. */
function showSourceRule(key: string) {
  showRule(key, openSourceId.value);
}
function showSource(id: string | null) {
  if (id && !openRuleId.value && !openSourceId.value)
    analytics.track("security_detail_opened", { view: "content_source" });
  openRuleId.value = null;
  openSourceId.value = id;
  const { rule: _r, source: _s, ...rest } = route.query;
  router.replace({ query: id ? { ...rest, source: id } : rest });
}
function stepRule(delta: number) {
  const ids = contextRuleIds.value;
  if (ids) {
    const next = stepRow(null, ids, (id) => id === openRuleId.value, delta);
    if (next) showRule(next.row, ruleContextSource.value);
    return;
  }
  const next = stepRow(
    rulesTable.value?.table,
    filteredRules.value,
    (r) => r.id === openRuleId.value,
    delta,
  );
  if (next) showRule(next.row.id);
}
function stepSource(delta: number) {
  const next = stepRow(
    sourcesTable.value?.table,
    filteredSources.value,
    (r) => r.id === openSourceId.value,
    delta,
  );
  if (next) showSource(next.row.id);
}

function shareFor(key: "rule" | "source", id: string | undefined) {
  if (!id || typeof window === "undefined") return "";
  const url = new URL(window.location.href);
  url.search = "";
  url.searchParams.set("org_identifier", orgId.value);
  url.searchParams.set("tab", key === "rule" ? "rules" : "sources");
  url.searchParams.set(key, id);
  return url.toString();
}

const ruleStreamChecks = computed<StreamCheck[]>(() => openRule.value?.checks ?? []);

const ruleTabs = computed<RecordTab[]>(() => [
  { name: "overview", label: t("siem.content.tab.overview"), icon: "dashboard" },
  {
    name: "streams",
    label: t("siem.content.tab.yourData"),
    icon: "database",
    count: ruleStreamChecks.value.length || null,
  },
  { name: "yaml", label: t("siem.content.tab.yaml"), icon: "code" },
]);

const ruleFacts = computed<RecordFact[]>(() => {
  const row = openRule.value;
  const rule = row?.rule;
  if (!row || !rule) return [];
  const detections = installed.value.get(rule.id ?? "")?.length ?? 0;
  return [
    { label: t("siem.common.severity"), value: t(toneLabelKey(toneOfSigmaLevel(rule.level))) },
    {
      label: t("siem.content.column.status"),
      value: rule.status ? t(`siem.content.status.${rule.status}`) : "",
    },
    {
      label: t("siem.content.column.yourData"),
      value: row.streams.length
        ? t("siem.content.streamCount", row.streams.length)
        : t("siem.content.noMatchingData"),
    },
    {
      label: t("siem.content.column.installed"),
      value: installPending.value
        ? "—"
        : detections
          ? t("siem.content.detectionCount", detections)
          : t("siem.content.notInstalled"),
    },
    { label: t("siem.content.field.author"), value: rule.author },
    { label: t("siem.content.field.modified"), value: rule.modified ?? rule.date },
    {
      label: t("siem.content.version.version"),
      value: rule.version ? t("siem.content.version.number", { version: rule.version }) : "",
    },
    { label: t("siem.content.version.license"), value: rule.license, mono: true },
    { label: t("siem.content.version.source"), value: rule.sourceRepo, mono: true },
  ];
});

/** Detections of the open rule with an update, an edit with a newer version, or a deprecation. */
const reviewRows = computed(() => {
  const rule = openRule.value?.rule;
  return rule ? needsReview(installed.value.get(rule.id ?? "") ?? [], rule.version) : [];
});
const updateOpen = ref(false);
const updateTarget = shallowRef<ContentUpdateTarget | null>(null);

function reviewUpdate(alert: Record<string, any>) {
  updateTarget.value = {
    alertId: String(alert.id ?? ""),
    name: String(alert.name ?? ""),
    stream: String(alert.stream_name ?? ""),
    sourceType: String(alert.context_attributes?.source_type ?? ""),
  };
  updateOpen.value = true;
}

/** The edited detection stays as it is; the newest version installs next to it under its own name. */
function forkUpdate(target: ContentUpdateTarget, version: number) {
  const rule = openRule.value?.rule;
  if (!rule || !canAuthor.value) return;
  router.push({
    path: "/security/detections",
    query: {
      org_identifier: orgId.value,
      sigma_id: rule.id ?? rule.key,
      stream: target.stream,
      ...(target.sourceType ? { source: target.sourceType } : {}),
      name: forkDetectionName(rule.title, version, target.stream),
    },
  });
}

const ruleTactics = computed(() =>
  (openRule.value?.rule.tactics ?? [])
    .map((x) => normalizeTactic(x))
    .filter((x): x is NonNullable<typeof x> => !!x),
);

/** The detection already running this rule, when there is exactly one to open. */
const installedDetection = computed(() => {
  const id = openRule.value?.rule.id;
  return id ? (installed.value.get(id)?.[0] ?? null) : null;
});

function install(ruleId: string, stream?: string, sourceId?: string) {
  if (!canAuthor.value) return;
  router.push({
    path: "/security/detections",
    query: {
      org_identifier: orgId.value,
      sigma_id: ruleId,
      ...(stream ? { stream } : {}),
      ...(sourceId ? { source: sourceId } : {}),
    },
  });
}

/** One-click install targets the stream only when there is a single runnable one. */
function installDefault(row: RuleRow) {
  const runnable = row.checks.filter((c) => c.compiled.runnable);
  const only = runnable.length === 1 ? runnable[0] : null;
  install(row.id, only?.stream, only?.source.id);
}

function viewDetection() {
  const id = installedDetection.value?.alert.id;
  if (!id) return;
  router.push({
    path: "/security/detections",
    query: { org_identifier: orgId.value, detection: String(id) },
  });
}

const sourceRuleColumns = computed<OTableColumnDef<CatalogRule>[]>(() => [
  { id: "severity", header: t("siem.common.severity"), accessorKey: "level", size: 110 },
  {
    id: "title",
    header: t("siem.content.column.rule"),
    accessorKey: "title",
    size: 320,
    minSize: 200,
    meta: { isName: true },
    sortable: true,
  },
  {
    id: "installed",
    header: t("siem.content.column.installed"),
    accessorKey: "id",
    size: 120,
  },
]);
const sourceRulesList = computed(() =>
  openSource.value ? rulesForSource(openSource.value.source, catalog.value) : [],
);
const sourceTabs = computed<RecordTab[]>(() => [
  {
    name: "streams",
    label: t("siem.content.tab.yourStreams"),
    icon: "database",
    count: openSource.value?.streams.length || null,
  },
  {
    name: "rules",
    label: t("siem.content.tab.rules"),
    icon: "rule",
    count: sourceRulesList.value.length || null,
  },
  { name: "mapping", label: t("siem.content.tab.mapping"), icon: "account-tree" },
]);
const sourceFacts = computed<RecordFact[]>(() => {
  const row = openSource.value;
  if (!row) return [];
  return [
    { label: t("siem.content.column.vendor"), value: row.vendor },
    { label: t("siem.content.column.ocsf"), value: row.ocsf },
    { label: t("siem.content.column.logsource"), value: row.logsource, mono: true },
    { label: t("siem.content.column.rules"), value: row.rules },
  ];
});
const mappingRows = computed<KeyValueRow[]>(() => {
  const source = openSource.value?.source;
  if (!source) return [];
  const rows: KeyValueRow[] = [
    {
      key: "required",
      label: t("siem.content.field.required"),
      value: (source.required ?? []).join(", "),
      mono: true,
    },
  ];
  if (source.signals?.length) {
    rows.push({
      key: "signals",
      label: t("siem.content.field.signals"),
      value: source.signals.join(", "),
      mono: true,
    });
  }
  for (const [column, paths] of Object.entries(source.map)) {
    if (!paths?.length) continue;
    rows.push({
      key: `map.${column}`,
      label: te(`siem.column.${column}`)
        ? t(`siem.column.${column}`)
        : translatedOr(`siem.content.mapColumn.${column}`, column),
      value: (paths as string[]).join(" · "),
      mono: true,
    });
  }
  return rows;
});

function openInEvents(stream: string) {
  router.push({
    path: "/security/events",
    query: { org_identifier: orgId.value, stream, period: "24h" },
  });
}

const STATUS_VARIANT: Record<string, "success-soft" | "blue-soft" | "amber-soft" | "default-soft"> =
  {
    stable: "success-soft",
    test: "blue-soft",
    experimental: "amber-soft",
  };
</script>

<template>
  <OPageLayout
    :title="t('siem.content.title')"
    :subtitle="t('siem.content.subtitle')"
    icon="menu-book"
    bleed
    :resizable="false"
    :sidebar-width="tab === 'rules' ? 256 : undefined"
    title-data-test="security-content-title"
  >
    <template #actions>
      <OButton
        variant="outline"
        size="icon-sm"
        icon-left="refresh"
        :loading="streamsLoading || rulesLoading || catalogQuery.isPending.value"
        data-test="security-content-refresh"
        @click="refresh"
      >
        <OTooltip :content="t('siem.content.refresh')" />
      </OButton>
    </template>

    <template #subnav>
      <OTabs v-model="tab" data-test="security-content-tabs">
        <OTab name="rules" data-test="security-content-tab-rules">
          <span class="flex items-center gap-1.5">
            <OIcon name="rule" size="sm" />{{ t("siem.content.tab.rules") }}
            <span
              class="bg-surface-subtle text-text-secondary text-2xs rounded-full px-1.5 font-semibold tabular-nums"
              >{{ catalog.length }}</span
            >
          </span>
        </OTab>
        <OTab name="sources" data-test="security-content-tab-sources">
          <span class="flex items-center gap-1.5">
            <OIcon name="database" size="sm" />{{ t("siem.content.tab.sources") }}
            <span
              class="bg-surface-subtle text-text-secondary text-2xs rounded-full px-1.5 font-semibold tabular-nums"
              >{{ sourceTypes.length }}</span
            >
          </span>
        </OTab>
      </OTabs>
    </template>

    <template v-if="tab === 'rules'" #sidebar>
      <nav
        class="flex min-h-0 flex-1 flex-col overflow-y-auto py-2"
        data-test="security-content-logsources"
      >
        <span
          class="px-page-edge text-text-secondary text-2xs pb-1 font-semibold tracking-wide uppercase"
        >
          {{ t("siem.content.logsources") }}
        </span>
        <ul role="group" class="flex flex-col">
          <li
            role="button"
            tabindex="0"
            class="px-page-edge hover:bg-surface-subtle focus-visible:ring-accent flex cursor-pointer items-center gap-2 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset"
            :class="
              !logsourceFilter
                ? 'bg-surface-subtle text-text-heading font-semibold'
                : 'text-text-heading'
            "
            data-test="security-content-logsource-all"
            @click="logsourceFilter = null"
            @keydown.enter="logsourceFilter = null"
            @keydown.space.prevent="logsourceFilter = null"
          >
            <span class="min-w-0 flex-1 truncate">{{ t("siem.content.allLogsources") }}</span>
            <span class="text-text-secondary text-2xs tabular-nums">{{ catalog.length }}</span>
          </li>
          <li
            v-for="group in logsourceGroups"
            :key="group.key"
            role="button"
            tabindex="0"
            class="px-page-edge hover:bg-surface-subtle focus-visible:ring-accent flex cursor-pointer items-center gap-2 py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-inset"
            :class="logsourceFilter === group.key ? 'bg-surface-subtle font-semibold' : ''"
            :data-test="`security-content-logsource-${group.key}`"
            @click="logsourceFilter = logsourceFilter === group.key ? null : group.key"
            @keydown.enter="logsourceFilter = logsourceFilter === group.key ? null : group.key"
            @keydown.space.prevent="
              logsourceFilter = logsourceFilter === group.key ? null : group.key
            "
          >
            <span class="text-text-heading min-w-0 flex-1 truncate font-mono text-xs"
              >{{ group.label }}<OTooltip :content="raw(group.label)"
            /></span>
            <span class="text-text-secondary text-2xs tabular-nums">{{ group.count }}</span>
          </li>
        </ul>
      </nav>
    </template>

    <div class="flex min-h-0 flex-1 flex-col">
      <SecurityNotices
        :notices="notices"
        class="mx-page-edge mt-2"
        data-test="security-content-notices"
      />
      <OBanner
        v-if="unfinished && canAuthor"
        variant="warning"
        icon="warning-amber"
        dense
        inline-actions
        class="mx-page-edge mt-2"
        data-test="security-content-bulk-resume"
      >
        {{
          t(
            "siem.content.bulk.resumeText",
            { n: unfinished.pending.length },
            unfinished.pending.length,
          )
        }}
        <template #actions>
          <OButton
            variant="outline"
            size="sm"
            data-test="security-content-bulk-discard"
            @click="discardInstall"
            >{{ t("siem.content.bulk.discard") }}</OButton
          >
          <OButton
            variant="primary"
            size="sm"
            :disabled="!resumeReady"
            data-test="security-content-bulk-resume-run"
            @click="resumeInstall"
            >{{ t("siem.content.bulk.resume") }}</OButton
          >
        </template>
      </OBanner>

      <SecurityAccessLock
        v-if="accessDenials.length"
        :denials="accessDenials"
        :reason="raw(forbiddenReason(streamsRefusal))"
        size="hero"
        data-test="security-content-access-lock"
      />
      <OTable
        v-else-if="tab === 'rules'"
        :data="filteredRules"
        :columns="ruleColumns"
        row-key="id"
        :page-size="50"
        :page-size-options="[50, 100, 250]"
        :show-global-filter="false"
        :persist-columns="true"
        table-id="security-content-rules"
        :enable-column-resize="true"
        :get-row-status-color="(row: RuleRow) => severityRailColor(row.tone)"
        :selection="canAuthor ? 'multiple' : 'none'"
        v-model:selected-ids="selectedRuleIds"
        :is-row-selectable="canBulkInstall"
        class="min-h-0 flex-1"
        ref="rulesTable"
        data-test="security-content-rules-table"
        @sort-change="() => nextTick(syncIndexes)"
        @row-click="(row: RuleRow) => showRule(row.id)"
      >
        <template #toolbar>
          <div class="contents">
            <div class="w-40 shrink-0 max-md:w-28">
              <OSelect
                :aria-label="t('siem.aria.severityFilter')"
                :model-value="ruleLevel"
                :options="levelOptions"
                :placeholder="t('siem.content.anyLevel')"
                clearable
                data-test="security-content-level"
                @update:model-value="(v: unknown) => (ruleLevel = v ? String(v) : null)"
              />
            </div>
            <OSearchInput
              v-model="ruleSearch"
              class="min-w-0 flex-1 max-md:min-w-32 md:min-w-48"
              :placeholder="t('siem.content.searchRules')"
              data-test="security-content-search-rules"
            />
            <OStatStrip
              compact-values
              :items="ruleStats"
              selectable
              :row="false"
              class="max-md:order-last"
              multiple
              :selected-keys="ruleFacets"
              default-key="all"
              data-test="security-content-rule-stats"
              @update:selected-keys="ruleFacets = $event as RuleFacet[]"
            />
            <OButton
              v-if="canAuthor"
              variant="outline"
              size="sm"
              icon-left="check-box"
              class="max-md:order-1"
              :disabled="installPending || checksLoading || !ruleCounts.ready"
              data-test="security-content-select-runnable"
              @click="selectRunnable"
            >
              {{ t("siem.content.selectRunnable") }}
              <OTooltip :content="t('siem.content.selectRunnableHint')" />
            </OButton>
          </div>
        </template>
        <template #selection-actions>
          <OButton
            variant="primary"
            size="sm"
            icon-left="add"
            :disabled="!bulkRules.length"
            data-test="security-content-install-selected"
            @click="bulkOpen = true"
            >{{ t("siem.content.installSelected") }}</OButton
          >
        </template>
        <template #cell-severity="{ row }">
          <OTag
            type="severity"
            :value="severityTagValue(row.tone)"
            :label="t(toneLabelKey(row.tone))"
            size="xs"
          />
        </template>
        <template #cell-title="{ row }">
          <span class="text-text-heading truncate font-medium">{{ row.title }}</span>
        </template>
        <template #cell-logsource="{ row }">
          <span class="text-text-secondary truncate font-mono text-xs">{{ row.logsource }}</span>
        </template>
        <template #cell-techniques="{ row }">
          <div class="flex min-w-0 gap-1 overflow-hidden">
            <OTag
              v-for="tech in row.techniques.slice(0, 2)"
              :key="tech"
              variant="purple-soft"
              shape="rounded"
              size="xs"
              >{{ tech }}</OTag
            >
            <span v-if="row.techniques.length > 2" class="text-text-secondary text-xs"
              >+{{ row.techniques.length - 2 }}</span
            >
            <span v-if="!row.techniques.length" class="text-text-secondary">—</span>
          </div>
        </template>
        <template #cell-status="{ row }">
          <OTag
            v-if="row.status"
            :variant="STATUS_VARIANT[row.status] ?? 'default-soft'"
            size="xs"
            >{{ translatedOr(`siem.content.status.${row.status}`, row.status) }}</OTag
          >
          <span v-else class="text-text-secondary">—</span>
        </template>
        <template #cell-streams="{ row }">
          <span v-if="streamsLoading" class="text-text-secondary">—</span>
          <OTag v-else-if="row.streams.length" variant="primary-soft" icon="database" size="xs">{{
            t("siem.content.streamCount", row.streams.length)
          }}</OTag>
          <span v-else class="text-text-secondary text-xs">{{
            t("siem.content.noMatchingData")
          }}</span>
        </template>
        <template #cell-installed="{ row }">
          <span v-if="installPending" class="text-text-secondary">—</span>
          <OTag
            v-else-if="row.badge"
            :variant="row.badge === 'edited' ? 'default-soft' : 'warning-soft'"
            :icon="row.badge === 'edited' ? 'edit' : 'update'"
            size="xs"
            :data-test="`security-content-version-${row.id}`"
            >{{ t(`siem.content.version.badge.${row.badge}`) }}</OTag
          >
          <OTag
            v-else-if="isPartlyInstalled(row)"
            variant="warning-soft"
            icon="lightbulb"
            size="xs"
            :data-test="`security-content-partial-${row.id}`"
            >{{
              t("siem.content.readyOnMore", { n: row.pending.length }, row.pending.length)
            }}</OTag
          >
          <OTag v-else-if="row.installed" variant="success-soft" icon="check-circle" size="xs">{{
            t("siem.content.installed")
          }}</OTag>
          <OTag v-else-if="row.matched.length" variant="warning-soft" icon="lightbulb" size="xs">{{
            t("siem.content.readyToInstall")
          }}</OTag>
          <span
            v-else-if="row.runnable.length"
            class="inline-flex"
            :data-test="`security-content-other-source-${row.id}`"
          >
            <OTag variant="default-soft" icon="info-outline" size="xs">{{
              t("siem.content.otherSourceOnly")
            }}</OTag>
            <OTooltip
              :content="
                t('siem.content.otherSourceOnlyHint', { logsource: row.rule.logsourceLabel })
              "
            />
          </span>
          <span
            v-else-if="row.streams.length"
            class="inline-flex"
            :data-test="`security-content-not-runnable-${row.id}`"
          >
            <OTag variant="default-soft" icon="hourglass-empty" size="xs">{{
              t("siem.content.notRunnableYet")
            }}</OTag>
            <OTooltip v-if="row.blocked" :content="row.blocked" />
          </span>
          <span v-else class="text-text-secondary">—</span>
        </template>
        <template #empty>
          <OEmptyState
            size="block"
            icon="search-off"
            :title="t('siem.content.noRules')"
            :filtered="ruleFiltersActive"
            @action="(id?: string) => id === 'clear-filters' && clearRuleFilters()"
          />
        </template>
      </OTable>

      <OTable
        v-else
        :data="filteredSources"
        :columns="sourceColumns"
        row-key="id"
        :loading="streamsLoading && !streams.length"
        :page-size="50"
        :page-size-options="[50, 100]"
        :show-global-filter="false"
        :persist-columns="true"
        table-id="security-content-sources"
        :get-row-status-color="(row: SourceRow) => (row.streams.length ? DETECTED_RAIL : undefined)"
        class="min-h-0 flex-1"
        ref="sourcesTable"
        data-test="security-content-sources-table"
        @sort-change="() => nextTick(syncIndexes)"
        @row-click="(row: SourceRow) => showSource(row.id)"
      >
        <template #toolbar>
          <OSearchInput
            v-model="sourceSearch"
            class="min-w-0 flex-1 max-md:min-w-32 md:min-w-48"
            :placeholder="t('siem.content.searchSources')"
            data-test="security-content-search-sources"
          />
          <OStatStrip
            compact-values
            :items="sourceStats"
            selectable
            :row="false"
            class="max-md:order-last"
            :selected-key="sourceFacet"
            data-test="security-content-source-stats"
            @select="
              (key: string) =>
                (sourceFacet = key === 'all' || sourceFacet === key ? null : 'detected')
            "
          />
        </template>
        <template #cell-label="{ row }">
          <div class="flex min-w-0 items-center gap-1.5">
            <span class="text-text-heading truncate font-medium">{{ row.label }}</span>
            <OTag v-if="row.telemetryOnly" variant="default-soft" size="xs">{{
              t("siem.content.telemetryOnly")
            }}</OTag>
          </div>
        </template>
        <template #cell-logsource="{ row }">
          <span class="text-text-secondary truncate font-mono text-xs">{{ row.logsource }}</span>
        </template>
        <template #cell-rules="{ row }">
          <span
            class="tabular-nums"
            :class="row.rules ? 'text-text-heading' : 'text-text-secondary'"
            >{{ row.rules }}</span
          >
        </template>
        <template #cell-streams="{ row }">
          <div v-if="row.streams.length" class="flex min-w-0 gap-1 overflow-hidden">
            <OTag
              v-for="s in row.streams.slice(0, 2)"
              :key="s"
              variant="success-soft"
              icon="database"
              size="xs"
              class="font-mono"
              >{{ s }}</OTag
            >
            <span v-if="row.streams.length > 2" class="text-text-secondary text-xs"
              >+{{ row.streams.length - 2 }}</span
            >
          </div>
          <span v-else class="text-text-secondary text-xs">{{
            t("siem.content.notDetected")
          }}</span>
        </template>
        <template #empty>
          <OEmptyState
            size="block"
            icon="search-off"
            :title="t('siem.content.noSources')"
            :filtered="!!sourceSearch || !!sourceFacet"
            @action="
              (id?: string) => {
                if (id === 'clear-filters') {
                  sourceSearch = '';
                  sourceFacet = null;
                }
              }
            "
          />
        </template>
      </OTable>
    </div>

    <SecurityRecordDrawer
      v-if="openRule"
      :open="!!openRule"
      v-model:tab="ruleTab"
      :title="openRule.title"
      :eyebrow="t('siem.content.ruleEyebrow')"
      :subtitle="openRule.logsource"
      icon="rule"
      :tone="openRule.tone"
      :facts="ruleFacts"
      :tabs="ruleTabs"
      :index="ruleIndex"
      :total="ruleTotal"
      :share-url="shareFor('rule', openRule.id)"
      data-test="security-content-rule-drawer"
      @close="showRule(null)"
      @prev="stepRule(-1)"
      @next="stepRule(1)"
    >
      <template #chips>
        <OTag
          type="severity"
          :value="severityTagValue(openRule.tone)"
          :label="t(toneLabelKey(openRule.tone))"
          size="sm"
        />
        <OTag
          v-if="openRule.status"
          :variant="STATUS_VARIANT[openRule.status] ?? 'default-soft'"
          size="sm"
          >{{ translatedOr(`siem.content.status.${openRule.status}`, openRule.status) }}</OTag
        >
        <OTag v-if="openRule.installed" variant="success-soft" icon="check-circle" size="sm">{{
          t("siem.content.installed")
        }}</OTag>
        <OTag
          v-if="openRule.badge"
          :variant="openRule.badge === 'edited' ? 'default-soft' : 'warning-soft'"
          size="sm"
          data-test="security-content-rule-version-badge"
          >{{ t(`siem.content.version.badge.${openRule.badge}`) }}</OTag
        >
        <OTag
          v-if="isPartlyInstalled(openRule)"
          variant="warning-soft"
          icon="lightbulb"
          size="sm"
          >{{
            t("siem.content.readyOnMore", { n: openRule.pending.length }, openRule.pending.length)
          }}</OTag
        >
        <OTag v-if="openRule.streams.length" variant="primary-soft" icon="database" size="sm">{{
          t("siem.content.streamCount", openRule.streams.length)
        }}</OTag>
      </template>

      <template #tab-overview>
        <OBanner
          v-for="row in reviewRows"
          :key="String(row.alert.id)"
          :variant="openRule.rule.deprecated ? 'warning' : 'info'"
          icon="info-outline"
          dense
          inline-actions
          :data-test="`security-content-rule-review-${row.alert.id}`"
        >
          {{
            openRule.rule.deprecated
              ? t("siem.content.version.deprecatedDetection", {
                  stream: String(row.alert.stream_name ?? ""),
                })
              : t("siem.content.version.updateDetection", {
                  stream: String(row.alert.stream_name ?? ""),
                  from: installedVersionOf(row),
                  to: openRule.rule.version ?? 1,
                })
          }}
          <template #actions>
            <OButton
              variant="outline"
              size="sm"
              :data-test="`security-content-rule-review-open-${row.alert.id}`"
              @click="reviewUpdate(row.alert)"
              >{{ t("siem.content.version.review") }}</OButton
            >
          </template>
        </OBanner>
        <p v-if="openRule.rule.description" class="text-text-heading text-sm leading-relaxed">
          {{ openRule.rule.description }}
        </p>
        <div v-if="openRule.techniques.length || ruleTactics.length" class="flex flex-col gap-2">
          <span class="text-text-secondary text-xs font-semibold tracking-wide uppercase">{{
            t("siem.common.mitre")
          }}</span>
          <div class="flex flex-wrap gap-1.5">
            <OTag v-for="tac in ruleTactics" :key="tac" variant="primary-soft" size="sm">{{
              t(`siem.mitre.tactics.${tac}`)
            }}</OTag>
          </div>
          <div class="flex flex-wrap gap-1">
            <OButton
              v-for="tech in openRule.techniques"
              :key="tech"
              as="a"
              :href="techniqueUrl(tech)"
              target="_blank"
              rel="noopener"
              variant="ghost-primary"
              size="xs"
              icon-right="open-in-new"
              :data-test="`security-content-rule-technique-${tech}`"
              >{{ tech }}</OButton
            >
          </div>
        </div>
        <div v-if="openRule.rule.falsepositives?.length" class="flex flex-col gap-2">
          <span class="text-text-secondary text-xs font-semibold tracking-wide uppercase">{{
            t("siem.content.falsePositives")
          }}</span>
          <ul class="bg-surface-subtle rounded-surface flex flex-col gap-1 px-4 py-3">
            <li
              v-for="fp in openRule.rule.falsepositives"
              :key="fp"
              class="text-text-heading flex items-start gap-2 text-sm"
            >
              <OIcon name="info-outline" size="xs" class="text-text-secondary mt-0.5 shrink-0" />{{
                fp
              }}
            </li>
          </ul>
        </div>
        <div v-if="openRule.rule.references?.length" class="flex flex-col gap-1">
          <span class="text-text-secondary text-xs font-semibold tracking-wide uppercase">{{
            t("siem.content.references")
          }}</span>
          <OButton
            v-for="(ref_, i) in openRule.rule.references"
            :key="ref_"
            as="a"
            :href="ref_"
            target="_blank"
            rel="noopener"
            variant="ghost-primary"
            size="xs"
            icon-right="open-in-new"
            class="justify-start truncate"
            :data-test="`security-content-rule-reference-${i}`"
            >{{ ref_ }}</OButton
          >
        </div>
      </template>

      <template #tab-streams>
        <OEmptyState
          v-if="!ruleStreamChecks.length"
          size="inline"
          icon="database"
          :title="t('siem.content.noStreamsForRule')"
          :description="t('siem.content.noStreamsForRuleHint', { logsource: openRule.logsource })"
        />
        <div
          v-for="check in ruleStreamChecks"
          :key="check.stream"
          class="border-border-default rounded-surface flex flex-col gap-2 border p-3"
          :data-test="`security-content-rule-stream-${check.stream}`"
        >
          <div class="flex items-center gap-2">
            <OIcon name="database" size="sm" class="text-text-secondary" />
            <span class="text-text-heading font-mono text-sm font-semibold">{{
              check.stream
            }}</span>
            <OTag variant="default-soft" size="xs">{{ check.source.label }}</OTag>
            <div class="flex-1" />
            <OTag
              :variant="check.compiled?.runnable ? 'success-soft' : 'warning-soft'"
              :icon="check.compiled?.runnable ? 'check-circle' : 'warning-amber'"
              size="xs"
              >{{
                check.compiled?.runnable
                  ? t("siem.content.runnable")
                  : t("siem.content.notRunnableYet")
              }}</OTag
            >
          </div>
          <span
            v-if="check.compiled && !check.compiled.runnable"
            class="text-text-secondary text-xs"
            >{{ blockedReason(check.compiled) }}</span
          >
          <span
            v-else-if="check.compiled && caveat(check.compiled)"
            class="text-text-secondary text-xs"
            >{{ caveat(check.compiled) }}</span
          >
          <div class="flex justify-end gap-2">
            <OButton
              variant="ghost"
              size="xs"
              icon-left="manage-search"
              :data-test="`security-content-rule-stream-events-${check.stream}`"
              @click="openInEvents(check.stream)"
              >{{ t("siem.content.openInEvents") }}</OButton
            >
            <OButton
              v-if="check.compiled?.runnable && canAuthor"
              variant="outline"
              size="xs"
              icon-left="add"
              :data-test="`security-content-rule-stream-install-${check.stream}`"
              @click="install(openRule.id, check.stream, check.source.id)"
              >{{ t("siem.content.installHere") }}</OButton
            >
          </div>
        </div>
      </template>

      <template #tab-yaml>
        <OCodeBlock :code="openRule.rule.yaml" lang="yaml" data-test="security-content-rule-yaml" />
      </template>

      <template #footer>
        <OButton
          v-if="installedDetection"
          variant="outline"
          size="sm-action"
          icon-left="shield-alert-outline"
          data-test="security-content-rule-view-detection"
          @click="viewDetection"
        >
          {{ t("siem.content.viewDetection") }}
        </OButton>
        <!-- A deprecated rule is only in the deprecated catalog, which install cannot find. -->
        <OButton
          v-if="!openRule.rule.deprecated"
          variant="primary"
          size="sm-action"
          icon-left="add"
          :disabled="!canAuthor"
          data-test="security-content-rule-install"
          @click="installDefault(openRule)"
        >
          {{ openRule.installed ? t("siem.content.installAgain") : t("siem.content.install") }}
          <OTooltip v-if="!canAuthor" :content="t('siem.access.needsAuthor')" />
        </OButton>
      </template>
    </SecurityRecordDrawer>

    <SecurityRecordDrawer
      v-if="openSource"
      :open="!!openSource"
      v-model:tab="sourceTab"
      :title="openSource.label"
      :eyebrow="t('siem.content.sourceEyebrow')"
      :subtitle="openSource.vendor"
      icon="database"
      :tone="openSource.streams.length ? 'success' : 'neutral'"
      :facts="sourceFacts"
      :tabs="sourceTabs"
      :index="sourceIndex"
      :total="filteredSources.length"
      :share-url="shareFor('source', openSource.id)"
      data-test="security-content-source-drawer"
      @close="showSource(null)"
      @prev="stepSource(-1)"
      @next="stepSource(1)"
    >
      <template #chips>
        <OTag
          :variant="openSource.streams.length ? 'success-soft' : 'default-soft'"
          :icon="openSource.streams.length ? 'check-circle' : 'help'"
          size="sm"
          >{{
            openSource.streams.length
              ? t("siem.content.detectedInData")
              : t("siem.content.notDetected")
          }}</OTag
        >
        <OTag v-if="openSource.telemetryOnly" variant="default-soft" size="sm">{{
          t("siem.content.telemetryOnly")
        }}</OTag>
      </template>

      <template #tab-streams>
        <OEmptyState
          v-if="!openSource.streams.length"
          size="inline"
          icon="cloud-upload"
          :title="t('siem.content.noStreamsForSource')"
          :description="
            t('siem.content.noStreamsForSourceHint', {
              fields: (openSource.source.required ?? []).join(', '),
            })
          "
        />
        <div
          v-for="s in openSource.streams"
          :key="s"
          class="border-border-default rounded-surface flex items-center gap-3 border p-3"
          :data-test="`security-content-source-stream-${s}`"
        >
          <OIcon name="database" size="sm" class="text-status-positive" />
          <span class="text-text-heading min-w-0 flex-1 truncate font-mono text-sm font-semibold">{{
            s
          }}</span>
          <OButton
            variant="outline"
            size="xs"
            icon-left="manage-search"
            :data-test="`security-content-source-stream-events-${s}`"
            @click="openInEvents(s)"
            >{{ t("siem.content.openInEvents") }}</OButton
          >
        </div>
      </template>

      <template #tab-rules>
        <OEmptyState
          v-if="!sourceRulesList.length"
          size="inline"
          icon="rule"
          :title="t('siem.content.noRulesForSource')"
        />
        <OTable
          v-else
          :data="sourceRulesList"
          :columns="sourceRuleColumns"
          row-key="key"
          :page-size="50"
          :page-size-options="[50, 100, 250]"
          :show-global-filter="false"
          :fill-height="false"
          data-test="security-content-source-rules-table"
          @row-click="(rule: CatalogRule) => showSourceRule(rule.key)"
        >
          <template #cell-severity="{ row }">
            <OTag
              type="severity"
              :value="severityTagValue(toneOfSigmaLevel(row.level))"
              :label="t(toneLabelKey(toneOfSigmaLevel(row.level)))"
              size="xs"
            />
          </template>
          <template #cell-title="{ row }">
            <span
              role="button"
              tabindex="0"
              class="text-text-heading focus-visible:ring-accent rounded-default min-w-0 truncate text-sm outline-none focus-visible:ring-2"
              :data-test="`security-content-source-rule-${row.key}`"
              @keydown.enter="showSourceRule(row.key)"
              @keydown.space.prevent="showSourceRule(row.key)"
              >{{ row.title }}</span
            >
          </template>
          <template #cell-installed="{ row }">
            <OTag
              v-if="installed.has(row.id ?? '')"
              variant="success-soft"
              icon="check-circle"
              size="xs"
              >{{ t("siem.content.installed") }}</OTag
            >
          </template>
        </OTable>
      </template>

      <template #tab-mapping>
        <p class="text-text-secondary text-xs leading-relaxed">
          {{ t("siem.content.mappingHint") }}
        </p>
        <SecurityKeyValues :rows="mappingRows" data-test="security-content-source-mapping" />
      </template>
    </SecurityRecordDrawer>

    <SecurityContentUpdateDialog
      v-model:open="updateOpen"
      :org-id="orgId"
      :target="updateTarget"
      :can-author="canAuthor"
      @updated="loadDetections(orgId)"
      @fork="forkUpdate"
      @open-rule="showRule"
    />

    <SecurityBulkInstallDialog
      v-model:open="bulkOpen"
      :org-id="orgId"
      :rules="bulkRules"
      :streams="bulkStreams"
      :existing-names="existingNames"
      :resume="resumeBatch"
      @done="onBulkDone"
    />
  </OPageLayout>
</template>
