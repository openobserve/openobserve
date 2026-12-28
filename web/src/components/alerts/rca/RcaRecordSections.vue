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

<!-- The parts of a run's record. The incident page leads with evidence; the assistant with the story. -->
<template>
  <template v-for="part in parts" :key="part">
    <RcaWhatHappened
      v-if="part === 'events'"
      ref="events"
      :boxed="boxed"
      :timeline="record.timeline"
      :evidence="record.evidence"
      :hypotheses="record.hypotheses"
      :org="org"
      :live="live"
      :timezone="timezone"
      :firings="firings"
      @open-hypothesis="showHypothesis"
    />
    <RcaHypotheses
      v-else-if="part === 'hypotheses'"
      ref="hypotheses"
      :boxed="boxed"
      :hypotheses="record.hypotheses"
      :outcome="record.card.outcome"
      :evidence="record.evidence"
      :org="org"
      :live="live"
      :can-steer="canSteer"
      :pending="pending"
      :sending="sending"
      @steer-action="$emit('steer-action', $event)"
    />
    <RcaEvidenceList
      v-else-if="part === 'evidence'"
      ref="evidence"
      :boxed="boxed"
      :evidence="record.evidence"
      :unverified="record.unverified"
      :hypotheses="record.hypotheses"
      :org="org"
      @open-hypothesis="showHypothesis"
    />
    <RcaBlindSpots
      v-else
      ref="blindSpots"
      :boxed="boxed"
      :blind-spots="record.blind_spots"
      :org="org"
      :live="live"
      :can-resume="canResume"
      :resuming="resuming"
      :triggering="triggering"
      @resume="$emit('resume')"
    />
  </template>
</template>

<script setup lang="ts">
import { computed, useTemplateRef } from "vue";
import type { IncidentAlert, RcaRunSummary, RcaSteerAction } from "@/services/incidents";
import RcaBlindSpots from "./RcaBlindSpots.vue";
import RcaEvidenceList from "./RcaEvidenceList.vue";
import RcaHypotheses from "./RcaHypotheses.vue";
import RcaWhatHappened from "./RcaWhatHappened.vue";

type Part = "evidence" | "hypotheses" | "events" | "blind-spots";

const props = withDefaults(
  defineProps<{
    record: RcaRunSummary;
    org: string;
    /** The run is still going. */
    live: boolean;
    /** A failed or cancelled run has no timeline to tell. */
    withEvents: boolean;
    /** The incident page's cards, in its order. */
    boxed?: boolean;
    timezone: string;
    firings: Pick<IncidentAlert, "alert_name" | "alert_fired_at">[];
    canSteer?: boolean;
    /** Hypothesis id → local part of the author of its unread action. */
    pending: Map<string, string>;
    sending?: boolean;
    canResume?: boolean;
    resuming?: boolean;
    triggering?: boolean;
  }>(),
  {
    boxed: false,
    canSteer: false,
    sending: false,
    canResume: false,
    resuming: false,
    triggering: false,
  },
);

defineEmits<{
  "steer-action": [request: { hypothesisId: string; action: RcaSteerAction }];
  resume: [];
}>();

const parts = computed<Part[]>(() => {
  const order: Part[] = props.boxed
    ? ["evidence", "hypotheses", "events", "blind-spots"]
    : ["events", "hypotheses", "evidence", "blind-spots"];
  return props.withEvents ? order : order.filter((part) => part !== "events");
});

// Refs inside v-for are arrays; each part shows once.
const events = useTemplateRef<InstanceType<typeof RcaWhatHappened>[]>("events");
const hypotheses = useTemplateRef<InstanceType<typeof RcaHypotheses>[]>("hypotheses");
const evidence = useTemplateRef<InstanceType<typeof RcaEvidenceList>[]>("evidence");
const blindSpots = useTemplateRef<InstanceType<typeof RcaBlindSpots>[]>("blindSpots");

const showHypothesis = (id: string) => hypotheses.value?.[0]?.showHypothesis(id);
const openEvidence = (number: number) => evidence.value?.[0]?.openEntry(number);
const showUnverified = () => evidence.value?.[0]?.showUnverified();

/** Scrolls to one part and moves focus there, so the keyboard goes on from it. */
const showPart = (part: Part) => {
  const shown = { events, hypotheses, evidence, "blind-spots": blindSpots }[part].value?.[0];
  const el = shown?.$el as HTMLElement | undefined;
  if (!el) return;
  el.scrollIntoView({ block: "start", behavior: "smooth" });
  el.tabIndex = -1;
  el.focus({ preventScroll: true });
};

defineExpose({ showHypothesis, openEvidence, showUnverified, showPart });
</script>
