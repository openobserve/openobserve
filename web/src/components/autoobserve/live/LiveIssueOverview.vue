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
  <div
    class="@container flex min-h-0 flex-1 flex-col gap-4 overflow-auto p-4 [&>*]:shrink-0"
    data-test="autoobserve-live-issue-overview"
  >
    <div class="flex min-h-6 flex-wrap items-center gap-2">
      <OTag type="severity" :value="item.incident.severity" size="sm" />
      <OTag type="incidentStatus" :value="item.incident.status" size="sm" />
      <OTag
        v-for="name in chips.shown"
        :key="name"
        variant="default-soft"
        shape="rounded"
        size="sm"
        class="max-w-full"
      >
        <OTruncatedText>{{ raw(name) }}</OTruncatedText>
      </OTag>
      <OTag
        v-if="chips.more"
        variant="default-soft"
        shape="rounded"
        size="sm"
        :title="chips.rest"
        :label="chips.more"
        data-test="autoobserve-live-issue-streams-more"
      />
      <OTag
        v-if="badge"
        :variant="badge.quiet ? 'error-soft' : 'default-soft'"
        shape="rounded"
        size="sm"
        icon="shield"
        :label="badge.label"
        data-test="autoobserve-live-issue-security-source"
      />
    </div>

    <div
      class="flex flex-col gap-4 @min-[64rem]:grid @min-[64rem]:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] @min-[64rem]:items-start"
    >
      <div
        class="contents @min-[64rem]:flex @min-[64rem]:min-w-0 @min-[64rem]:flex-col @min-[64rem]:gap-4"
      >
        <OCard variant="glass" data-test="autoobserve-issue-rca">
          <OCardSection role="header" dense>
            <OIcon name="psychology" size="sm" class="text-text-secondary" />
            <OText variant="panel-title">{{
              headline ? t("autoobserve.drawer.rca") : t("autoobserve.issueLive.whatHappened")
            }}</OText>
          </OCardSection>
          <OCardSection role="body" dense class="flex flex-col gap-3">
            <p class="text-text-body text-sm wrap-anywhere" data-test="autoobserve-live-issue-why">
              {{ why }}
            </p>
            <p
              v-if="!headline && causeNote && !flags.context"
              class="text-text-secondary -mt-2 text-xs"
              data-test="autoobserve-live-issue-no-cause"
            >
              {{ causeNote }}
            </p>
            <CauseList
              v-if="context"
              :key="item.incident.id"
              :context="context"
              :recovered="recovered"
              :now-ms="nowMs"
              :step="stepSlot"
            >
              <NextStepLine v-if="stepShown" :context="context" :now-ms="nowMs" />
              <IssueCheckSlot
                v-else-if="stepSlot"
                v-bind="check"
                :band="band"
                :reason="bandReason"
              />
            </CauseList>
            <!-- An item the engine found no issue for may gain context on a later poll, so its block stays reserved. -->
            <div
              v-else-if="flags.context"
              class="flex flex-col gap-3"
              :class="stepSlot ? BLOCK_HEIGHT.step : BLOCK_HEIGHT.bare"
              data-test="autoobserve-live-issue-context-held"
            >
              <IssueCheckSlot v-if="stepSlot" v-bind="check" :band="band" :reason="bandReason" />
              <p
                v-if="!headline && causeNote"
                class="text-text-secondary text-xs"
                data-test="autoobserve-live-issue-no-cause"
              >
                {{ causeNote }}
              </p>
            </div>
            <div
              v-if="!stepSlot"
              class="bg-surface-subtle rounded-surface flex flex-col gap-1.5 p-3"
            >
              <span class="text-text-body text-xs font-medium">{{ check.title }}</span>
              <p
                class="text-text-heading text-sm wrap-anywhere"
                data-test="autoobserve-live-issue-likely"
              >
                {{ check.text }}
              </p>
            </div>
            <AoConfidenceMeter v-if="band && !stepSlot" :band="band" :reason="bandReason" />
            <IssueSignal
              v-if="!service"
              :stream="streams[0] ?? null"
              :anchor-us="item.finding.first_seen_at"
              :end-us="issueEndUs(item)"
              :active="item.incident.status !== 'resolved'"
              size="card"
              class="border-border-subtle border-t pt-3"
              data-test="autoobserve-issue-chart"
            />
            <p
              v-if="!service && streams.length > 1"
              class="text-text-secondary text-xs wrap-anywhere"
              data-test="autoobserve-issue-chart-note"
            >
              {{
                t(
                  "autoobserve.issueLive.spark.leadNote",
                  { stream: raw(streams[0].name), count: streams.length - 1 },
                  streams.length - 1,
                )
              }}
            </p>
            <OButton
              variant="ghost-primary"
              size="xs"
              class="self-start"
              data-test="autoobserve-issue-see-evidence"
              @click="emit('see-evidence')"
            >
              {{ t("autoobserve.issueLive.seeAnalysis") }}
            </OButton>
          </OCardSection>
        </OCard>
        <OCard
          variant="glass"
          class="order-1 @min-[64rem]:order-none"
          data-test="autoobserve-issue-notification"
        >
          <OCardSection role="header" dense>
            <OIcon :name="notice.icon" size="sm" class="text-text-secondary" />
            <OText variant="panel-title">{{ notice.title }}</OText>
          </OCardSection>
          <OCardSection role="body" dense class="flex flex-col gap-2">
            <p
              class="text-sm wrap-anywhere"
              :class="NOTICE_INK[notice.tone]"
              :data-tone="notice.tone"
              data-test="autoobserve-live-issue-page"
            >
              {{ notice.text }}
            </p>
            <p
              v-if="pageNote"
              class="text-text-secondary text-xs wrap-anywhere"
              data-test="autoobserve-live-issue-page-note"
            >
              {{ pageNote }}
            </p>
            <OButton
              v-if="notice.coveredBy"
              variant="ghost-primary"
              size="xs"
              class="self-start"
              data-test="autoobserve-live-issue-covering"
              @click="router.push(incidentLink(org, notice.coveredBy))"
            >
              {{ t("autoobserveLive.incidents.openCovering") }}
            </OButton>
            <OButton
              v-if="notice.routing"
              variant="outline"
              size="sm"
              class="self-start"
              data-test="autoobserve-live-issue-routing"
              @click="router.push({ name: 'onCallRouting', query: { org_identifier: org } })"
            >
              {{ t("autoobserveLive.incidents.routing") }}
            </OButton>
            <p class="text-text-secondary text-xs">{{ t("autoobserve.issueLive.pageNote") }}</p>
          </OCardSection>
        </OCard>
      </div>
      <div
        class="contents @min-[64rem]:flex @min-[64rem]:min-w-0 @min-[64rem]:flex-col @min-[64rem]:gap-4"
      >
        <OCard variant="glass" data-test="autoobserve-issue-timeline">
          <OCardSection role="header" dense>
            <OIcon name="timeline" size="sm" class="text-text-secondary" />
            <OText variant="panel-title">{{ t("autoobserve.drawer.timeline") }}</OText>
          </OCardSection>
          <OCardSection role="body" dense class="flex flex-col gap-2">
            <OTimeline>
              <OTimelineItem
                v-for="(entry, i) in timeline.entries"
                :key="i"
                :label="raw(entry.at)"
                :title="entry.title"
                :subtitle="entry.detail || undefined"
                :variant="entry.variant"
              />
            </OTimeline>
            <p
              v-if="eventsFailed"
              class="text-status-error-text text-xs"
              role="alert"
              data-test="autoobserve-live-issue-events-error"
            >
              {{ t("autoobserve.issueLive.eventsFailed") }}
            </p>
            <OButton
              v-if="timeline.more"
              variant="ghost-primary"
              size="xs"
              class="self-start"
              data-test="autoobserve-live-issue-timeline-more"
              @click="emit('open-activity')"
            >
              {{ t("autoobserve.issueLive.timelineMore", { count: timeline.more }, timeline.more) }}
            </OButton>
          </OCardSection>
        </OCard>
        <OCard v-if="!service" variant="glass" data-test="autoobserve-issue-blast">
          <OCardSection role="header" dense>
            <OIcon name="hub" size="sm" class="text-text-secondary" />
            <OText variant="panel-title">{{ t("autoobserve.drawer.blastRadius") }}</OText>
          </OCardSection>
          <OCardSection role="body" dense class="flex flex-col gap-1.5">
            <span class="text-text-secondary text-xs font-medium">{{
              t("autoobserve.issueLive.affectedStreams")
            }}</span>
            <div class="flex flex-wrap gap-1">
              <OTag
                v-for="s in blast.shown"
                :key="`${s.type}/${s.name}`"
                :variant="s.recoveredUs === null ? 'error-soft' : 'default-soft'"
                shape="rounded"
                size="sm"
                class="max-w-full"
                :title="s.recoveredUs === null ? stillOut : backText"
                data-test="autoobserve-live-issue-blast-stream"
              >
                <OTruncatedText>{{ raw(s.name) }}</OTruncatedText>
              </OTag>
              <span v-if="blast.more" class="text-text-secondary self-center text-xs">{{
                blast.more
              }}</span>
            </div>
            <p class="text-text-secondary text-xs">{{ t("autoobserve.issueLive.blastNote") }}</p>
          </OCardSection>
        </OCard>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import OTag from "@/lib/core/Badge/OTag.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTimeline from "@/lib/data/Timeline/OTimeline.vue";
import OTimelineItem from "@/lib/data/Timeline/OTimelineItem.vue";
import type { AutoObserveIncidentItem } from "@/services/autoobserve";
import type { RcaBand } from "@/services/incidents";
import { SERVICE_ERRORS_KIND, pagedFindingCopy } from "../insight/kindCopy";
import AoConfidenceMeter from "./AoConfidenceMeter.vue";
import CauseList from "./CauseList.vue";
import NextStepLine from "./NextStepLine.vue";
import { BLOCK_HEIGHT, securityBadge } from "./causeCopy";
import { incidentLink, pageOutcomeCopy } from "./incidentsCopy";
import IssueCheckSlot from "./IssueCheckSlot.vue";
import IssueSignal from "./IssueSignal.vue";
import { issueEndUs, type IssueStreamInfo, type IssueTimelineView } from "./issueModel";
import { issueContextOf, showsNextStep } from "./liveAdapter";
import { useContextFlags, useLiveZone } from "./liveModel";

type NoticeTone = "neutral" | "warning" | "error";

const props = defineProps<{
  item: AutoObserveIncidentItem;
  streams: IssueStreamInfo[];
  why: I18nText;
  next: I18nText;
  headline: I18nText | null;
  // Why the card holds no cause, when no analysis named one.
  causeNote: I18nText | null;
  band: RcaBand | null;
  bandReason: string | null;
  // How the severity rose, or what would still raise it.
  pageNote: I18nText | null;
  timeline: IssueTimelineView;
  eventsFailed: boolean;
  nowMs: number;
}>();

const emit = defineEmits<{ "see-evidence": []; "open-activity": [] }>();

const { t, locale } = useI18nTyped();
const router = useRouter();
const store = useStore();
const zone = useLiveZone();

const NOTICE_INK: Record<NoticeTone, string> = {
  neutral: "text-text-body",
  warning: "text-status-warning-text",
  error: "text-status-error-text",
};

// Three chips fit the header row, and twelve the blast radius; the rest fold into a count.
const HEADER_CHIPS = 3;
const BLAST_CHIPS = 12;

const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");

const more = (n: number) =>
  t("autoobserve.issueLive.andMore", { count: new Intl.NumberFormat(locale.value).format(n) }, n);

const chips = computed(() => {
  const names = props.streams.map((s) => s.name);
  const rest = names.slice(HEADER_CHIPS);
  return {
    shown: names.slice(0, HEADER_CHIPS),
    more: rest.length ? raw(`+${rest.length}`) : null,
    rest: rest.join(", "),
  };
});

const blast = computed(() => ({
  shown: props.streams.slice(0, BLAST_CHIPS),
  more: props.streams.length > BLAST_CHIPS ? more(props.streams.length - BLAST_CHIPS) : null,
}));

// The row chart and the blast radius read streams; a service finding is about its error rate.
const service = computed(() => props.item.finding.kind === SERVICE_ERRORS_KIND);

const flags = useContextFlags();

const context = computed(() => (flags.value.context ? issueContextOf(props.item) : null));

const recovered = computed(() => issueEndUs(props.item) !== null);

// With its flag on, the Next step slot replaces the older check box and meter even when no step comes.
const stepSlot = computed(() => flags.value.step);
const stepShown = computed(() => !!context.value && stepSlot.value && showsNextStep(context.value));

const check = computed(() => ({
  title: props.headline
    ? t("autoobserve.drawer.likelyCause")
    : t("autoobserve.issueLive.whatToCheck"),
  text: props.headline ?? props.next,
}));

const badge = computed(() =>
  context.value ? securityBadge(t, context.value, recovered.value) : null,
);

const stillOut = computed(() => t("autoobserve.issueLive.stillOut"));
const backText = computed(() => t("autoobserve.issueLive.back"));

const notice = computed<{
  title: I18nText;
  text: I18nText;
  tone: NoticeTone;
  icon: IconName;
  routing: boolean;
  coveredBy?: string;
}>(() => {
  const page = pagedFindingCopy(t, zone.value, props.item, props.nowMs).page;
  if (!page)
    return {
      title: t("autoobserve.issueLive.notice.none"),
      text: t("autoobserve.issueLive.notice.noneText"),
      tone: "neutral",
      icon: "notifications-paused",
      routing: false,
    };
  const tone: NoticeTone = page.tone === "pending" ? "neutral" : page.tone;
  const title = pageOutcomeCopy(t, props.item.page)?.title ?? t("autoobserve.drawer.notification");
  return {
    title,
    text: page.text,
    tone,
    icon: "send",
    routing: page.routing,
    coveredBy: page.coveredBy,
  };
});
</script>
