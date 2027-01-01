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
<!-- One entry of the activity list: a card when it matters, one line when it is routine. -->
<template>
  <article
    class="min-w-0 text-sm"
    :class="
      entry.look === 'card'
        ? [
            'rounded-surface border-border-default border border-s-3 px-3.5 py-2.5',
            CARD[entry.tone],
          ]
        : 'py-1'
    "
    data-test="incident-activity-entry"
    :data-look="entry.look"
    :data-category="entry.category"
  >
    <div
      class="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 *:max-w-full"
      :class="{ 'flex-col': entry.look === 'card' }"
    >
      <h3
        v-if="entry.look !== 'firing'"
        class="text-text-heading m-0 text-sm font-semibold"
        data-test="incident-activity-title"
      >
        {{ entry.title }}
      </h3>
      <!-- A fragment wider than its column must wrap inside it, not push the card out. -->
      <p v-if="entry.sentence" class="text-text-body m-0 min-w-0 wrap-anywhere">
        <i18n-t
          :keypath="entry.sentence.key"
          :plural="entry.sentence.plural"
          tag="span"
          scope="global"
        >
          <template v-for="(part, name) in entry.sentence.parts" #[name] :key="name">
            <code
              v-if="part.kind === 'alert'"
              class="rounded-default bg-surface-subtle text-text-code px-1 font-mono text-[0.875em] wrap-anywhere"
              >{{ part.value }}</code
            >
            <router-link
              v-else-if="part.kind === 'incident' && part.id"
              :to="incidentRoute(part.id)"
              class="text-text-link underline"
              data-test="incident-activity-incident-link"
              >{{ part.value }}</router-link
            >
            <template v-else>{{ part.value }}</template>
          </template>
        </i18n-t>
      </p>
      <p v-if="entry.text" class="text-text-body m-0 min-w-0 wrap-anywhere">{{ entry.text }}</p>
      <p
        v-if="entry.message"
        class="text-text-body m-0 min-w-0 wrap-anywhere whitespace-pre-line"
        data-test="incident-activity-message"
      >
        {{ entry.message }}
      </p>
      <p
        v-for="(detail, index) in entry.details"
        :key="index"
        class="text-text-secondary m-0 min-w-0 wrap-anywhere"
        data-test="incident-activity-detail"
      >
        {{ detail }}
      </p>
      <div
        v-if="entry.labels?.length"
        class="flex min-w-0 flex-wrap items-center gap-1.5"
        data-test="incident-activity-labels"
      >
        <span v-if="entry.look === 'card'" class="text-text-secondary text-xs">{{
          t("alerts.incidents.labels")
        }}</span>
        <ODimensionChip
          v-for="[key, value] in entry.labels"
          :key="key"
          :dim-key="key"
          :value="value"
        />
      </div>
    </div>

    <template v-if="entry.steps?.length">
      <OButton
        variant="link"
        class="mt-1 text-xs no-underline! enabled:hover:underline!"
        :icon-right="stepsOpen ? 'expand-less' : 'expand-more'"
        :aria-expanded="stepsOpen"
        :aria-controls="stepsId"
        data-test="incident-activity-steps-toggle"
        @click="stepsOpen = !stepsOpen"
        >{{
          stepsOpen
            ? t("alerts.incidents.timeline.hideSteps")
            : t("alerts.incidents.timeline.showSteps")
        }}</OButton
      >
      <ol
        v-if="stepsOpen"
        :id="stepsId"
        class="m-0 mt-1.5 flex list-none flex-col gap-1 p-0 text-xs"
        data-test="incident-activity-steps"
      >
        <li v-for="(step, index) in entry.steps" :key="index" class="flex min-w-0 gap-2">
          <time class="text-text-secondary shrink-0 tabular-nums">{{ timeOf(step.at) }}</time>
          <span class="text-text-body min-w-0 wrap-anywhere">
            <span v-if="step.who" class="font-semibold">{{ step.who }}{{ " " }}</span
            >{{ step.text }}
            <span v-if="step.detail" class="text-text-secondary block">{{ step.detail }}</span>
          </span>
        </li>
      </ol>
    </template>
  </article>
</template>

<script setup lang="ts">
import { ref, useId } from "vue";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import { useI18nTyped } from "@/types/i18n";
import type { ActivityEntry, ActivityTone } from "./activityTypes";

const CARD: Record<ActivityTone, string> = {
  neutral: "border-s-text-secondary",
  critical: "border-s-status-error-text bg-status-error-bg",
  warning: "border-s-status-warning-text",
  info: "border-s-status-info-text",
  ok: "border-s-status-success-text",
  ai: "border-s-badge-purple-ol-border",
  accent: "border-s-accent bg-accent/8",
};

const props = defineProps<{
  entry: ActivityEntry;
  orgId: string;
  /** A step's clock time in the page's zone. */
  timeOf: (us: number) => string;
}>();

const { t } = useI18nTyped();
const stepsId = useId();
const stepsOpen = ref(false);

const incidentRoute = (id: string) => ({
  name: "incidentDetail",
  params: { id },
  query: { org_identifier: props.orgId },
});
</script>
