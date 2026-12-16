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
  The provenance rail: why this team, and the ids worth pasting into a
  channel.

  It was a bare `<dl>` inside the view, which is why "routed because" and the
  ids ended up on different screens from each other. One card so they can be
  read in one glance, and so the same block can be reused when an incident
  grows its own detail page.
-->
<template>
  <OCard variant="glass" data-test="oncall-about-page">
    <OCardSection role="header" dense>
      <OText variant="card-title">{{ t("oncall.routingDetails") }}</OText>
    </OCardSection>

    <OCardSection role="body" dense>
      <ODescriptionList dense label-width="narrow">
        <!-- The engine records why it picked this team. It was only ever
             readable by scrolling the timeline, which is not where somebody
             asks "why me". The winning rule draws as the same key|value chips
             the routing tab draws it with, not a hand-built equation, so a
             dimension reads the same wherever it appears. -->
        <ODescriptionItem v-if="showRoutingReason" :label="t('oncall.routedBy')">
          <span class="flex min-w-0 flex-col items-start gap-1">
            <span class="max-w-full wrap-anywhere" data-test="oncall-about-routing-reason">
              <!-- Unrecognised wording: show the record's team, not the server's prose. -->
              <OTag
                v-if="fallbackRouted && teamDeleted"
                variant="default-soft"
                size="sm"
                data-test="oncall-about-routing-team-deleted"
              >
                {{ t("oncall.deletedTeam") }}
              </OTag>
              <router-link
                target="_blank"
                rel="noopener"
                v-else-if="fallbackRouted && teamId"
                class="text-accent font-medium"
                :to="{
                  name: 'onCallTeamDetail',
                  params: { teamId, tab: 'overview' },
                  query: { org_identifier: orgId },
                }"
                data-test="oncall-about-routing-id-link"
              >
                {{ raw(teamName) }}
              </router-link>
              <span
                v-else-if="routingDimensions.length"
                class="flex flex-wrap items-center gap-1.5"
                data-test="oncall-about-routing-dimensions"
              >
                <ODimensionChip
                  v-for="dimension in routingDimensions"
                  :key="dimension.name"
                  :dim-key="dimension.name"
                  :value="dimension.value"
                  tooltip
                />
              </span>
              <span v-else>{{ routedByPrimary }}</span>
            </span>

            <!-- What routing considered and passed over on the way. Absent from
                 the card until now, and it is the half that answers "why NOT
                 the team I expected". -->
            <OButton
              v-if="routingNotes.length"
              variant="ghost-muted"
              size="xs"
              class="-ms-1.5"
              :icon-right="showRoutingNotes ? 'expand-less' : 'expand-more'"
              :aria-expanded="showRoutingNotes"
              data-test="oncall-about-routing-notes-toggle"
              @click="showRoutingNotes = !showRoutingNotes"
            >
              {{
                noteLabels.length
                  ? t("oncall.routingShowLabels", { count: noteLabels.length })
                  : t("oncall.routingShowDetails")
              }}
            </OButton>
            <template v-if="showRoutingNotes">
              <span
                v-if="noteLabels.length"
                class="flex max-w-full flex-wrap items-center gap-1.5"
                data-test="oncall-about-routing-note-labels"
              >
                <ODimensionChip
                  v-for="label in noteLabels"
                  :key="label.name"
                  :dim-key="label.name"
                  :value="label.value"
                  tooltip
                />
              </span>
              <span
                v-for="(note, index) in otherNotes"
                :key="index"
                class="text-text-secondary max-w-full text-xs wrap-anywhere"
                :data-test="`oncall-about-routing-note-${index}`"
              >
                {{ raw(note) }}
              </span>
            </template>
          </span>
        </ODescriptionItem>

        <ODescriptionItem :label="t('oncall.team')">
          <span v-if="!teamId" class="text-status-error-text" data-test="oncall-about-team-none">{{
            t("oncall.statUnrouted")
          }}</span>
          <OTag
            v-else-if="teamDeleted"
            variant="default-soft"
            size="sm"
            data-test="oncall-about-team-deleted"
          >
            {{ t("oncall.deletedTeam") }}
          </OTag>
          <OSkeleton v-else-if="!teamName" class="h-4 w-24" data-test="oncall-about-team-pending" />
          <router-link
            target="_blank"
            rel="noopener"
            v-else
            class="text-accent"
            :to="{
              name: 'onCallTeamDetail',
              params: { teamId, tab: 'overview' },
              query: { org_identifier: orgId },
            }"
            data-test="oncall-about-team-link"
          >
            {{ raw(teamName) }}
          </router-link>
        </ODescriptionItem>

        <ODescriptionItem v-if="subjectStream" :label="t('oncall.subjectStream')">
          <OTruncatedText class="block" data-test="oncall-about-subject-stream">{{
            raw(subjectStream)
          }}</OTruncatedText>
        </ODescriptionItem>

        <ODescriptionItem v-if="cause" :label="t('oncall.resolveCause')">
          <span data-test="oncall-about-cause">
            {{ t(`oncall.cause_${cause}`) }}
            <span v-if="causeNote" class="text-text-secondary">{{ raw(causeNote) }}</span>
          </span>
        </ODescriptionItem>

        <ODescriptionItem v-if="incidentId" :label="t('oncall.incident')">
          <OSkeleton
            v-if="incidentLoading"
            class="h-4 w-40"
            data-test="oncall-about-incident-pending"
          />
          <router-link
            target="_blank"
            rel="noopener"
            v-else
            class="text-accent min-w-0"
            :to="{
              name: 'incidentDetail',
              params: { id: incidentId },
              query: { org_identifier: orgId },
            }"
            data-test="oncall-about-incident-link"
          >
            <OTruncatedText class="block">{{ raw(incidentTitle || incidentId) }}</OTruncatedText>
          </router-link>
        </ODescriptionItem>

        <!-- When the subject IS the incident, this row would repeat the
             Incident row above under the misleading "Alert" label instead of
             adding information, so it only ever applies to an alert subject. -->
        <ODescriptionItem v-if="subjectType === 'alert'" :label="subjectLabel">
          <span
            class="rounded-default border-border-default bg-surface-panel flex min-w-0 items-center gap-2 border px-2.5 py-1 text-xs"
            data-test="oncall-about-subject-id"
          >
            <!-- The id a responder reads here is the rule they then go and
                 change — the threshold that woke them at 3am. It links
                 straight to the editor rather than a paste into the alert
                 list's search box. -->
            <router-link
              target="_blank"
              rel="noopener"
              v-if="alertEditRoute"
              class="text-accent min-w-0 flex-1 font-mono"
              :to="alertEditRoute"
              data-test="oncall-about-subject-link"
            >
              <OTruncatedText class="block">{{ raw(sourceId) }}</OTruncatedText>
            </router-link>
            <span v-else class="text-text-body min-w-0 flex-1 truncate font-mono">
              {{ raw(sourceId) }}
            </span>
            <OButton
              variant="ghost"
              size="icon-xs"
              icon-left="content-copy"
              :aria-label="t('common.copyToClipboard')"
              data-test="oncall-about-copy-subject"
              @click="copySubjectId"
            />
          </span>
        </ODescriptionItem>
      </ODescriptionList>
    </OCardSection>
  </OCard>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import type { RouteLocationRaw } from "vue-router";

import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import ODescriptionList from "@/lib/lists/DescriptionList/ODescriptionList.vue";
import ODescriptionItem from "@/lib/lists/DescriptionList/ODescriptionItem.vue";
import type { ResolutionCause, SubjectType } from "@/ts/interfaces/oncall";
import type { RoutingMechanism } from "@/utils/oncall";
import { parseRoutingReason } from "@/utils/oncall";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";

const props = withDefaults(
  defineProps<{
    orgId: string;
    /** `null` for an unrouted page, which has no team to link to. */
    teamId: string | null;
    teamName: string;
    /** The team is gone from the team list, so there is nothing to link to. */
    teamDeleted?: boolean;
    subjectType: SubjectType;
    sourceId: string;
    /** The engine's sentence for why this team was picked. */
    routingReason?: string | null;
    subjectStream?: string | null;
    incidentId?: string | null;
    /** The incident's own title; the id stands in only when it could not be read. */
    incidentTitle?: string | null;
    /** The title is still on its way, so the row skeletons instead of flashing the id. */
    incidentLoading?: boolean;
    cause?: ResolutionCause | null;
    causeNote?: string | null;
  }>(),
  {
    teamDeleted: false,
    routingReason: null,
    subjectStream: null,
    incidentId: null,
    incidentTitle: null,
    incidentLoading: false,
    cause: null,
    causeNote: null,
  },
);

const { t } = useI18nTyped();

/// The sentence read back into its parts, or null when the wording drifted —
/// in which case the card prints what the server sent rather than a guess.
const routing = computed(() => parseRoutingReason(props.routingReason));

const MECHANISM_COPY = {
  ownership: "oncall.routedByOwnership",
  explicit: "oncall.routedByAlert",
  default: "oncall.routedToDefault",
  unrouted: "oncall.routedNowhere",
} as const satisfies Record<RoutingMechanism, I18nKey>;

const mechanismLine = computed<I18nText>(() => {
  const parsed = routing.value;
  if (!parsed) return raw(props.routingReason);
  return t(MECHANISM_COPY[parsed.mechanism]);
});

const routingDimensions = computed(() =>
  Object.entries(routing.value?.dimensions ?? {}).map(([name, value]) => ({ name, value })),
);

const routingNotes = computed(() => routing.value?.notes ?? []);

const UNCOVERED = "no ownership rule covers ";
/// A covers-note as chips, or null when a value itself holds `=` and the server's unescaped list can't be split safely.
function coveredLabels(note: string): { name: string; value: string }[] | null {
  if (!note.startsWith(UNCOVERED)) return null;
  const pairs = note
    .slice(UNCOVERED.length)
    .split(/,\s(?=[\w.-]+=)/)
    .map((pair) => {
      const at = pair.indexOf("=");
      return { name: pair.slice(0, at).trim(), value: pair.slice(at + 1).trim() };
    });
  return pairs.every((pair) => pair.name && !pair.value.includes("=")) ? pairs : null;
}
/// The signal's labels the engine listed while looking for an owner, drawn as chips instead of one long string.
const noteLabels = computed(() => routingNotes.value.flatMap((note) => coveredLabels(note) ?? []));
const otherNotes = computed(() => routingNotes.value.filter((note) => !coveredLabels(note)));
const showRoutingNotes = ref(false);

/// Text fallback for a recognised mechanism with no dimensions to draw as
/// chips.
const routedByPrimary = computed<I18nText>(() => {
  const parsed = routing.value;
  if (!parsed) return raw(props.routingReason);
  return mechanismLine.value;
});

/// An unrecognised "routed to …" sentence links the record's own team, by the record's id.
const fallbackRouted = computed(() => {
  if (!props.routingReason || routing.value) return false;
  const decision = props.routingReason.split("; ").pop()?.trim() ?? "";
  return decision.startsWith("routed to ");
});

/// A page routed `explicit` was not routed at all — the alert names its team,
/// no rule was consulted and none could have changed the outcome. With no
/// dimensions and no notes to show, the row is a label, a sentence that says
/// "nothing happened here", and a link to rules that had no say, so the whole
/// row goes. Every other mechanism is the engine's own account of a decision —
/// which rule matched, or why none did — and that is the answer to "why me".
const showRoutingReason = computed(
  () =>
    Boolean(props.routingReason) &&
    (routing.value?.mechanism !== "explicit" ||
      routingDimensions.value.length > 0 ||
      routingNotes.value.length > 0),
);

const subjectLabel = computed(() => t("oncall.alertId"));

/// The alert's editor, which lives on the LIST route behind `action=update`
/// rather than on a route of its own — `AlertDetail.editAlert` navigates the
/// same way, including the "default" folder, because neither screen is told
/// which folder the alert sits in and the list fetches it by id regardless.
const alertEditRoute = computed<RouteLocationRaw | null>(() =>
  props.subjectType === "alert" && props.sourceId
    ? {
        name: "alertList",
        query: {
          org_identifier: props.orgId,
          action: "update",
          alert_id: props.sourceId,
          folder: "default",
        },
      }
    : null,
);

async function copySubjectId() {
  await copyToClipboard(props.sourceId, t);
}
</script>
