<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import SecurityRecordDrawer, {
  type RecordFact,
} from "@/components/security/SecurityRecordDrawer.vue";
import SecurityVulnClusters from "@/components/security/SecurityVulnClusters.vue";
import { cveImagesQuery } from "@/services/securityVulnerabilities.queries";
import { formatEventCount } from "@/utils/formatters";
import { severityTagValue } from "@/utils/security/severity";
import { securityDay } from "@/utils/security/time";
import {
  RANK_TONE,
  countClusters,
  rankLabel,
  type CveRow,
  type VulnSnapshot,
} from "@/utils/security/vulnerabilities";

const props = defineProps<{
  orgId: string;
  snapshot: VulnSnapshot;
  cve: CveRow;
  /** The scanner stopped, so nothing here is current. */
  stale: boolean;
  /** Clusters that have not reported it for 48 hours are named only when the page includes those. */
  includeGone: boolean;
  index: number | null;
  total: number;
  shareUrl: string;
}>();
const emit = defineEmits<{ close: []; step: [delta: number]; image: [id: string] }>();

const { t } = useI18nTyped();
const images = useQuery(() => cveImagesQuery(props.orgId, props.snapshot, props.cve.id));
const affected = computed(() =>
  (images.data.value?.rows ?? []).map((a) =>
    props.includeGone ? a : { ...a, clusters: a.clusters.filter((c) => !c.goneSince) },
  ),
);

/** Images drawn before "Show all": a CVE in a base image can be in thousands. */
const FIRST_IMAGES = 100;
const showAll = ref(false);
watch(
  () => props.cve.id,
  () => (showAll.value = false),
);
const groups = computed(() => {
  const now = affected.value.filter((a) => !a.gone);
  const gone = affected.value.filter((a) => a.gone);
  return [
    {
      key: "now",
      rows: now,
      clusters: countClusters(now),
      title: t("siem.vulnerabilities.affected", { n: formatEventCount(now.length) }, now.length),
    },
    {
      key: "gone",
      rows: gone,
      clusters: countClusters(gone),
      title: t(
        now.length ? "siem.vulnerabilities.affectedGoneMore" : "siem.vulnerabilities.affectedGone",
        { n: formatEventCount(gone.length) },
        gone.length,
      ),
    },
  ].filter((g) => g.rows.length);
});

const facts = computed<RecordFact[]>(() => {
  const c = props.cve;
  const high = c.sinceStart
    ? t("siem.vulnerabilities.before", { day: securityDay(props.snapshot.oldest / 1000) })
    : c.since
      ? t("siem.vulnerabilities.since", { day: securityDay(c.since / 1000) })
      : "—";
  return [
    { label: t("siem.vulnerabilities.col.score"), value: c.score ? c.score.toFixed(1) : "—" },
    { label: t("siem.vulnerabilities.affectedLabel"), value: formatEventCount(c.images) },
    { label: t("siem.vulnerabilities.fixedVersions"), value: formatEventCount(c.fixed.length) },
    { label: t("siem.vulnerabilities.highOrCritical"), value: high },
  ];
});
</script>

<template>
  <SecurityRecordDrawer
    open
    :title="cve.id"
    :eyebrow="t('siem.vulnerabilities.col.cve')"
    icon="bug-report"
    :tone="RANK_TONE[cve.sev]"
    :facts="facts"
    :index="index"
    :total="total"
    :share-url="shareUrl"
    data-test="security-vulnerability-drawer"
    @close="emit('close')"
    @prev="emit('step', -1)"
    @next="emit('step', 1)"
  >
    <template #chips>
      <OTag
        type="severity"
        :value="severityTagValue(RANK_TONE[cve.sev])"
        :label="rankLabel(t, cve.sev)"
        size="sm"
      />
      <OTag v-if="cve.isNew" variant="primary-soft" size="sm">{{
        t("siem.vulnerabilities.new")
      }}</OTag>
      <OTag v-if="cve.gone || stale" variant="default-soft" size="sm">{{
        t("siem.vulnerabilities.notSeenSince", { day: securityDay(cve.last / 1000) })
      }}</OTag>
    </template>
    <template v-if="cve.title" #summary>
      <p class="text-text-heading text-sm leading-relaxed">{{ cve.title }}</p>
    </template>

    <div v-if="images.isPending.value" class="flex flex-col gap-3" aria-busy="true">
      <OSkeleton v-for="n in 4" :key="n" type="text" class="h-10 w-full" />
    </div>
    <OEmptyState
      v-else-if="images.isError.value && !affected.length"
      size="inline"
      icon="error-outline"
      :title="t('siem.vulnerabilities.detailError')"
      :action-label="t('siem.vulnerabilities.retry')"
      data-test="security-vulnerability-drawer-error"
      @action="images.refetch()"
    />
    <p
      v-if="images.data.value?.incomplete"
      class="text-status-warning-text text-sm"
      role="status"
      data-test="security-vulnerability-drawer-incomplete"
    >
      {{ t("siem.vulnerabilities.partial") }}
    </p>
    <section v-for="g in groups" :key="g.key" class="flex flex-col gap-2">
      <div class="flex flex-col gap-1.5">
        <h3 class="text-text-heading text-sm font-semibold">{{ g.title }}</h3>
        <SecurityVulnClusters v-if="g.clusters.length" :clusters="g.clusters" />
      </div>
      <div class="border-border-default rounded-surface overflow-hidden border">
        <div
          v-for="a in showAll ? g.rows : g.rows.slice(0, FIRST_IMAGES)"
          :key="a.image"
          class="border-border-subtle hover:bg-surface-subtle focus-visible:ring-accent flex cursor-pointer items-start gap-3 border-b px-3 py-2 outline-none last:border-b-0 focus-visible:ring-2 focus-visible:ring-inset"
          role="button"
          tabindex="0"
          :data-test="`security-vulnerability-drawer-image-${a.image}`"
          @click="emit('image', a.image)"
          @keydown.enter="emit('image', a.image)"
          @keydown.space.prevent="emit('image', a.image)"
        >
          <div class="flex min-w-0 flex-1 flex-col gap-1">
            <OTruncatedText class="text-text-heading font-mono text-xs font-semibold">{{
              a.image
            }}</OTruncatedText>
            <SecurityVulnClusters v-if="a.clusters.length" :clusters="a.clusters" />
            <span
              v-for="u in a.upgrades"
              :key="u.packages.join() + u.installed + u.fixed.join()"
              class="text-text-body text-xs break-words"
            >
              {{ u.packages.join(", ") }}
              <span class="font-mono"
                >{{ u.installed }} →
                {{ u.fixed.join(", ") || t("siem.vulnerabilities.plan.noFix") }}</span
              >
            </span>
          </div>
          <span v-if="a.gone" class="text-text-secondary shrink-0 text-xs">{{
            t("siem.vulnerabilities.notSeenHereSince", { day: securityDay(a.last / 1000) })
          }}</span>
          <OTag
            type="severity"
            :value="severityTagValue(RANK_TONE[a.sev])"
            :label="rankLabel(t, a.sev)"
            size="xs"
            class="shrink-0"
          />
        </div>
      </div>
      <OButton
        v-if="!showAll && g.rows.length > FIRST_IMAGES"
        variant="outline"
        size="sm"
        class="self-start"
        data-test="security-vulnerability-drawer-show-all"
        @click="showAll = true"
        >{{
          t("siem.vulnerabilities.showAll", { n: raw(formatEventCount(g.rows.length)) })
        }}</OButton
      >
    </section>
    <template v-if="cve.link" #footer>
      <OButton
        as="a"
        :href="cve.link"
        target="_blank"
        rel="noopener noreferrer"
        variant="outline"
        size="sm-action"
        icon-right="open-in-new"
        data-test="security-vulnerability-drawer-advisory"
        >{{ t("siem.vulnerabilities.openAdvisory") }}</OButton
      >
    </template>
  </SecurityRecordDrawer>
</template>
