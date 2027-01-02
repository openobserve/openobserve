<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- The image is what gets rebuilt, so the plan and its case live here. -->
<script setup lang="ts">
import { computed, ref } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { useRouter } from "vue-router";
import { raw, useI18nTyped } from "@/types/i18n";
import analytics from "@/services/product_analytics";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import SecurityRecordDrawer, {
  type RecordFact,
} from "@/components/security/SecurityRecordDrawer.vue";
import SecurityVulnClusters from "@/components/security/SecurityVulnClusters.vue";
import SecurityOpenCaseDialog from "@/components/security/SecurityOpenCaseDialog.vue";
import { useSecurityAccess } from "@/composables/security/useSecurityAccess";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import type { PromoteEventOptions } from "@/services/securityCases";
import { promoteEventMutation, titledCaseQuery } from "@/services/securityCases.queries";
import { imagePackagesQuery } from "@/services/securityVulnerabilities.queries";
import { copyToClipboard } from "@/utils/clipboard";
import { formatEventCount } from "@/utils/formatters";
import { STATUS_VARIANT, type CaseStatus } from "@/utils/security/cases";
import { severityTagValue } from "@/utils/security/severity";
import { securityDay, securityTime } from "@/utils/security/time";
import {
  RANK_TONE,
  imageCaseTitle,
  isSerious,
  planText,
  rankLabel,
  targetNotes,
  type ImageRow,
  type PackagePlan,
  type VulnSnapshot,
} from "@/utils/security/vulnerabilities";

const props = defineProps<{
  orgId: string;
  snapshot: VulnSnapshot;
  image: ImageRow;
  /** The scanner stopped, so nothing here is current. */
  stale: boolean;
  index: number | null;
  total: number;
  shareUrl: string;
}>();
const emit = defineEmits<{ close: []; step: [delta: number]; cve: [id: string] }>();
/** The open form belongs to this image, so the image must not change behind it. */
const step = (delta: number) => {
  if (!dialogOpen.value) emit("step", delta);
};

const { t } = useI18nTyped();
const router = useRouter();
const { canTriage } = useSecurityAccess();
const { nameOf } = useOrgUserNames();
const count = (n: number) => formatEventCount(n);

const findings = useQuery(() => ({
  ...imagePackagesQuery(
    props.orgId,
    props.snapshot,
    props.image.id,
    props.image.gone ? "gone" : "current",
  ),
  enabled: props.image.cves > 0,
}));
const packages = computed(() => (props.image.cves ? (findings.data.value?.rows ?? []) : []));
/** Without every finding, "covers all" could be wrong, so no plan is offered. */
const incomplete = computed(() => props.image.cves > 0 && !!findings.data.value?.incomplete);
const target = (p: PackagePlan) => (incomplete.value ? null : p.target);
const notes = (p: PackagePlan) =>
  incomplete.value
    ? ""
    : targetNotes(t, p)
        .map((note) => ` · ${note}`)
        .join("");

const subtitle = computed(() => {
  const i = props.image;
  return raw(
    [
      i.workloads
        ? t("siem.vulnerabilities.workloads", { n: count(i.workloads) }, i.workloads)
        : "",
      i.gone || props.stale
        ? t("siem.vulnerabilities.notSeenSince", { day: securityDay(i.last / 1000) })
        : t(`siem.vulnerabilities.${i.scannedAt ? "scanned" : "reported"}`, {
            time: securityTime((i.scannedAt ?? i.last) / 1000),
          }),
    ]
      .filter(Boolean)
      .join(" · "),
  );
});
const facts = computed<RecordFact[]>(() => {
  const i = props.image;
  // A report that found something we do not hold must not read as zero CVEs.
  const value = (n: number) => (i.counted ? count(n) : "—");
  return [
    { label: t("siem.vulnerabilities.fact.critical"), value: value(i.critical) },
    { label: t("siem.vulnerabilities.fact.high"), value: value(i.high) },
    { label: t("siem.vulnerabilities.fact.notRated"), value: value(i.notRated) },
    { label: t("siem.vulnerabilities.fact.all"), value: value(i.cves) },
  ];
});
const groups = computed(() => {
  const serious = packages.value.filter(isSerious);
  const rest = packages.value.filter((p) => !isSerious(p));
  const title = (key: string, n: number) => t(`siem.vulnerabilities.${key}`, { n: count(n) }, n);
  return [
    { key: "serious", title: title("packagesSerious", serious.length), rows: serious },
    {
      key: "rest",
      title: title(serious.length ? "packagesRestMore" : "packagesRest", rest.length),
      rows: rest,
    },
  ].filter((g) => g.rows.length);
});

/** The plan is for whoever runs the image now, so a cluster that left it is not named. */
const clustersNow = computed(() => {
  const { gone, clusters } = props.image;
  return clusters.filter((c) => gone || !c.goneSince).map((c) => c.name);
});
const plan = computed(() =>
  packages.value.length && !incomplete.value
    ? planText(t, {
        image: props.image.id,
        workloads: props.image.workloads,
        clusters: clustersNow.value,
        scannedAt: props.image.scannedAt,
        last: props.image.last,
        packages: packages.value,
        url: props.shareUrl,
      })
    : "",
);
const copyPlan = () => copyToClipboard(plan.value, t);

const caseTitle = computed(() => imageCaseTitle(props.image.id));
// Always asked again: its owner and status change on the Cases page, seconds before coming back here.
const openCase = useQuery(() => ({
  ...titledCaseQuery(props.orgId, caseTitle.value),
  refetchOnMount: "always" as const,
}));
const existing = computed(() => openCase.data.value ?? null);
const owner = computed(() =>
  existing.value?.assigned_to
    ? raw(nameOf(existing.value.assigned_to))
    : t("siem.cases.unassigned"),
);
const dialogOpen = ref(false);
const promote = useMutation(() => promoteEventMutation(props.orgId));

async function submitCase(options: PromoteEventOptions): Promise<boolean> {
  // Someone else may have opened the case since this drawer did.
  const latest = await openCase.refetch();
  if (latest.data) {
    toast({ variant: "info", message: t("siem.vulnerabilities.case.already") });
    return true;
  }
  try {
    if (latest.isError) throw latest.error;
    const opened = await promote.mutateAsync({
      event: {
        stream: props.image.source,
        timestamp: props.image.last,
        fields: { o2_vuln_image: props.image.id },
      },
      ...options,
    });
    analytics.track("security_image_case_opened");
    toast({
      variant: "success",
      message: t("siem.drawer.caseOpened", { title: raw(opened.title || opened.id) }),
    });
    void openCase.refetch();
    return true;
  } catch (e: any) {
    toast({
      variant: "error",
      message: raw(e?.response?.data?.message) || t("siem.vulnerabilities.case.openError"),
    });
    return false;
  }
}
const viewCase = () =>
  router.push({
    name: "securityCases",
    query: { org_identifier: props.orgId, case: existing.value!.id },
  });
</script>

<template>
  <SecurityRecordDrawer
    open
    :title="image.id"
    :eyebrow="t('siem.vulnerabilities.col.image')"
    :subtitle="subtitle"
    icon="deployed-code"
    :facts="facts"
    :index="index"
    :total="total"
    :share-url="shareUrl"
    data-test="security-vulnerability-image-drawer"
    @close="emit('close')"
    @prev="step(-1)"
    @next="step(1)"
  >
    <template v-if="image.clusters.length" #chips>
      <SecurityVulnClusters :clusters="image.clusters" />
    </template>
    <section v-if="image.cves || existing" class="flex flex-col gap-2">
      <h3 class="text-text-heading text-sm font-semibold">
        {{ t("siem.vulnerabilities.case.label") }}
      </h3>
      <div
        class="border-border-default rounded-surface flex min-h-13 items-center gap-2 border px-3"
        :aria-busy="openCase.isPending.value"
        data-test="security-vulnerability-image-case"
      >
        <OSkeleton v-if="openCase.isPending.value" type="text" class="h-4 w-1/2" />
        <template v-else-if="existing">
          <OTag type="severity" :value="existing.severity.toLowerCase()" size="xs" />
          <span class="flex min-w-0 flex-1 flex-col">
            <OTruncatedText class="text-text-heading text-sm font-medium">{{
              existing.title
            }}</OTruncatedText>
            <OTruncatedText class="text-text-secondary text-xs">{{ owner }}</OTruncatedText>
          </span>
          <OTag :variant="STATUS_VARIANT[existing.status as CaseStatus]" size="xs">{{
            t(`siem.caseStatus.${existing.status as CaseStatus}`)
          }}</OTag>
          <OButton
            variant="outline"
            size="sm"
            data-test="security-vulnerability-view-case"
            @click="viewCase"
            >{{ t("siem.vulnerabilities.case.view") }}</OButton
          >
        </template>
        <template v-else-if="openCase.isError.value">
          <span class="text-status-error-text flex-1 text-sm">{{
            t("siem.vulnerabilities.case.loadError")
          }}</span>
          <OButton
            variant="outline"
            size="sm"
            :loading="openCase.isFetching.value"
            data-test="security-vulnerability-case-retry"
            @click="openCase.refetch()"
            >{{ t("siem.vulnerabilities.retry") }}</OButton
          >
        </template>
        <template v-else>
          <span class="text-text-secondary flex-1 text-sm">{{
            t("siem.vulnerabilities.case.none")
          }}</span>
          <OButton
            v-if="canTriage && !image.gone"
            variant="outline"
            size="sm"
            icon-left="assignment"
            :disabled="!plan"
            data-test="security-vulnerability-open-case"
            @click="dialogOpen = true"
            >{{ t("siem.drawer.openCase") }}</OButton
          >
        </template>
      </div>
    </section>

    <OEmptyState
      v-if="image.clean"
      size="inline"
      icon="task-alt"
      :title="t('siem.vulnerabilities.clean')"
      :description="t('siem.vulnerabilities.cleanHint')"
      data-test="security-vulnerability-image-clean"
    />
    <p
      v-else-if="image.missing"
      class="text-text-body text-sm"
      data-test="security-vulnerability-image-missing"
    >
      {{ t("siem.vulnerabilities.findingsMissing") }}
    </p>
    <template v-else-if="image.cves">
      <div class="flex flex-col gap-1">
        <div class="flex items-center justify-between gap-3">
          <h3 class="text-text-heading text-sm font-semibold">
            {{ t("siem.vulnerabilities.plan.title") }}
          </h3>
          <OButton
            variant="outline"
            size="sm"
            icon-left="content-copy"
            :disabled="!plan"
            data-test="security-vulnerability-copy-plan"
            @click="copyPlan"
            >{{ t("siem.vulnerabilities.plan.copy") }}</OButton
          >
        </div>
        <p class="text-text-body text-xs">{{ t("siem.vulnerabilities.plan.hint") }}</p>
        <p class="text-text-secondary text-xs">
          {{ t(`siem.vulnerabilities.plan.${image.gone ? "windowGone" : "window"}`) }}
        </p>
      </div>
      <div v-if="findings.isPending.value" class="flex flex-col gap-3" aria-busy="true">
        <OSkeleton v-for="n in 4" :key="n" type="text" class="h-10 w-full" />
      </div>
      <OEmptyState
        v-else-if="findings.isError.value && !packages.length"
        size="inline"
        icon="error-outline"
        :title="t('siem.vulnerabilities.detailError')"
        :action-label="t('siem.vulnerabilities.retry')"
        data-test="security-vulnerability-image-error"
        @action="findings.refetch()"
      />
      <p
        v-if="findings.data.value?.incomplete"
        class="text-status-warning-text text-sm"
        role="status"
        data-test="security-vulnerability-image-incomplete"
      >
        {{ t("siem.vulnerabilities.planIncomplete") }}
      </p>
      <section v-for="g in groups" :key="g.key" class="flex flex-col gap-2">
        <h4 class="text-text-secondary text-xs font-semibold">{{ g.title }}</h4>
        <div
          class="border-border-default rounded-surface divide-border-subtle divide-y overflow-hidden border"
        >
          <OCollapsible
            v-for="p in g.rows"
            :key="`${image.id} ${p.key}`"
            trigger-class="!rounded-none !px-3 !py-2"
            :data-test="`security-vulnerability-package-${p.key}`"
          >
            <template #trigger="{ open }">
              <OIcon
                name="expand-more"
                size="sm"
                class="text-text-secondary shrink-0 motion-safe:transition-transform"
                :class="open ? 'rotate-0' : '-rotate-90'"
              />
              <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                <OTruncatedText class="text-text-heading font-mono text-xs font-semibold">{{
                  p.name
                }}</OTruncatedText>
                <span class="text-text-secondary font-mono text-xs break-words"
                  >{{ p.installed }} →
                  <span v-if="target(p)" class="text-text-heading font-semibold">{{
                    target(p)
                  }}</span
                  ><template v-else-if="p.fixed.length === 1">{{ p.fixed[0] }}</template
                  ><span v-else class="font-sans">{{
                    p.fixed.length
                      ? t(
                          "siem.vulnerabilities.fixedCount",
                          { n: count(p.fixed.length) },
                          p.fixed.length,
                        )
                      : t("siem.vulnerabilities.plan.noFix")
                  }}</span
                  ><span class="font-sans">{{ notes(p) }}</span></span
                >
              </span>
              <span class="flex shrink-0 items-center gap-1 max-md:flex-col max-md:items-end">
                <OTag v-if="p.critical" variant="error-soft" size="xs">{{
                  t("siem.vulnerabilities.plan.critical", { n: count(p.critical) })
                }}</OTag>
                <OTag v-if="p.high" variant="orange-soft" size="xs">{{
                  t("siem.vulnerabilities.plan.high", { n: count(p.high) })
                }}</OTag>
                <OTag v-if="p.scored" variant="orange-soft" size="xs">{{
                  t("siem.vulnerabilities.plan.scored", { n: count(p.scored) })
                }}</OTag>
                <OTag v-if="p.notRated" variant="default-soft" size="xs">{{
                  t("siem.vulnerabilities.plan.notRated", { n: count(p.notRated) })
                }}</OTag>
                <OTag v-if="!isSerious(p) && !p.notRated" variant="default-soft" size="xs">{{
                  t("siem.vulnerabilities.mediumOrLow")
                }}</OTag>
              </span>
            </template>
            <div
              class="border-border-subtle bg-surface-subtle flex flex-col gap-3 border-t px-3 py-3"
            >
              <div v-if="p.fixed.length > 1 && !target(p)" class="flex flex-col gap-0.5">
                <span class="text-text-secondary text-xs">{{
                  t("siem.vulnerabilities.allFixed")
                }}</span>
                <span class="text-text-heading font-mono text-xs break-words">{{
                  p.fixed.join(", ")
                }}</span>
              </div>
              <div
                class="grid grid-cols-[auto_auto_auto_1fr] items-center gap-x-4 gap-y-1.5 text-xs"
              >
                <span class="text-text-secondary">{{
                  t("siem.vulnerabilities.plan.cves", { n: count(p.cves.length) }, p.cves.length)
                }}</span>
                <span class="text-text-secondary">{{
                  t("siem.vulnerabilities.col.severity")
                }}</span>
                <span class="text-text-secondary">{{ t("siem.vulnerabilities.col.score") }}</span>
                <span class="text-text-secondary">{{ t("siem.vulnerabilities.col.fixed") }}</span>
                <template v-for="c in p.cves" :key="c.id">
                  <span
                    class="text-text-link focus-visible:ring-accent rounded-default cursor-pointer font-mono outline-none hover:underline focus-visible:ring-2"
                    role="link"
                    tabindex="0"
                    :data-test="`security-vulnerability-package-cve-${c.id}`"
                    @click="emit('cve', c.id)"
                    @keydown.enter="emit('cve', c.id)"
                    >{{ c.id }}</span
                  >
                  <OTag
                    type="severity"
                    :value="severityTagValue(RANK_TONE[c.sev])"
                    :label="rankLabel(t, c.sev)"
                    size="xs"
                    class="justify-self-start"
                  />
                  <span class="tabular-nums">{{ c.score ? c.score.toFixed(1) : "—" }}</span>
                  <span class="min-w-0 font-mono break-words">{{ c.fixed.join(", ") || "—" }}</span>
                </template>
              </div>
            </div>
          </OCollapsible>
        </div>
      </section>
    </template>
  </SecurityRecordDrawer>
  <SecurityOpenCaseDialog
    v-if="dialogOpen"
    v-model:open="dialogOpen"
    subject="image"
    :default-title="caseTitle"
    default-priority="P2"
    :default-note="plan"
    :entities="[]"
    :submit="submitCase"
  />
</template>
