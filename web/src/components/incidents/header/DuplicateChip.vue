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
  <OPopover
    v-if="duplicates.length"
    v-model:open="menuOpen"
    :aria-label="label"
    content-class="w-100 max-w-[calc(100vw-2rem)] p-3"
  >
    <template #trigger>
      <OTag
        variant="warning-soft"
        size="md"
        :dot="false"
        clickable
        class="ring-badge-warning-ol-border/35! focus-visible:ring-badge-focus-ring! h-5.5 max-w-full gap-1! px-2! py-0! tracking-normal"
        data-test="incident-duplicate-chip"
      >
        <template #icon><OIcon name="merge" class="size-3.5!" /></template>
        <OTruncatedText :tooltip="false" :focusable="false">{{ label }}</OTruncatedText>
        <OIcon name="expand-more" class="size-3.5!" />
      </OTag>
    </template>
    <div data-test="incident-duplicate-popover" class="grid gap-2">
      <p class="text-compact font-semibold">{{ t("alerts.incidents.moves.possibleDuplicates") }}</p>
      <div
        v-for="duplicate in duplicates"
        :key="duplicate.id"
        class="border-border-default grid gap-1 border-b pb-2 last:border-b-0 last:pb-0"
      >
        <div class="flex flex-wrap items-center gap-2 text-sm">
          <OTag
            v-if="duplicate.incident"
            type="incidentPriority"
            :value="duplicate.incident.severity"
          />
          <RouterLink
            :to="{
              name: 'incidentDetail',
              params: { id: duplicate.id },
              query: { org_identifier: org },
            }"
            :data-test="`incident-duplicate-open-${duplicate.id}`"
            class="text-text-heading font-medium hover:underline"
          >
            {{
              duplicate.incident?.title ||
              t("alerts.incidents.v2.respond.openDuplicate", { id: duplicate.displayId })
            }}
          </RouterLink>
          <span v-if="duplicate.incident?.title" class="text-text-secondary text-xs">
            {{ duplicate.displayId }}
          </span>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <OButton
            v-if="
              canMoveIncident(current) && duplicate.incident && canMoveIncident(duplicate.incident)
            "
            size="xs"
            variant="primary"
            icon-left="merge"
            :data-test="`incident-duplicate-merge-${duplicate.id}`"
            @click="mergeWith(duplicate.incident)"
          >
            {{ t("alerts.incidents.moves.merge") }}
          </OButton>
          <RouterLink
            :to="{
              name: 'incidentDetail',
              params: { id: duplicate.id },
              query: { org_identifier: org },
            }"
            target="_blank"
            rel="noopener noreferrer"
            :aria-label="t('alerts.incidents.moves.compareWith', { id: duplicate.displayId })"
            :data-test="`incident-duplicate-compare-${duplicate.id}`"
            class="text-text-link text-xs hover:underline"
          >
            {{ t("alerts.incidents.moves.compare") }}
          </RouterLink>
          <OButton
            size="xs"
            variant="ghost"
            :data-test="`incident-duplicate-keep-separate-${duplicate.id}`"
            :disabled="dismiss.isPending.value"
            @click="dismiss.mutate(duplicate.id)"
          >
            {{
              duplicates.length === 1
                ? t("alerts.incidents.v2.respond.keepDuplicateSeparate")
                : t("alerts.incidents.v2.respond.keepDuplicateSeparateFrom", {
                    id: duplicate.displayId,
                  })
            }}
          </OButton>
        </div>
      </div>
    </div>
  </OPopover>
</template>

<script setup lang="ts">
import { useMutation, useQueries } from "@tanstack/vue-query";
import { computed, ref, watch } from "vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import { canMoveIncident, type MoveIncident } from "@/utils/incidents/incidentMoves";
import { dismissDuplicateIncidentMutation, incidentQuery } from "@/services/incidents.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import { incidentDisplayId } from "@/utils/incidents/incidentNumber";
import { apiErrorMessage } from "@/utils/oncall";

const props = defineProps<{
  org: string;
  incidentId: string;
  ids: readonly string[];
  current?: MoveIncident;
}>();
const emit = defineEmits<{ dismissed: []; merge: [other: MoveIncident] }>();
const { t } = useI18nTyped();

const menuOpen = ref(false);
// A poll must not pull a focused item out from under an open menu.
const shownIds = ref<readonly string[]>(props.ids);
watch([() => props.ids, menuOpen], ([ids, open]) => {
  if (!open) shownIds.value = ids;
});
const details = useQueries({
  queries: () => shownIds.value.map((id) => incidentQuery(props.org, id)),
});
const duplicates = computed(() =>
  shownIds.value.map((id, index) => {
    const incident = details.value[index]?.data;
    return {
      id,
      incident: incident?.id === id ? incident : undefined,
      displayId: incidentDisplayId(incident?.id === id ? incident : { id }),
    };
  }),
);
const label = computed(() =>
  duplicates.value.length === 1
    ? t("alerts.incidents.v2.respond.duplicate", { id: duplicates.value[0].displayId })
    : t("alerts.incidents.v2.respond.why.duplicates", duplicates.value.length),
);

function mergeWith(other: MoveIncident) {
  menuOpen.value = false;
  emit("merge", other);
}

const dismiss = useMutation(() => ({
  ...dismissDuplicateIncidentMutation(props.org, props.incidentId),
  onSuccess: () => emit("dismissed"),
  onError: (error) => {
    const message = apiErrorMessage(error);
    toast({
      variant: "error",
      message: message ? raw(message) : t("alerts.incidents.v2.respond.keepDuplicateSeparateError"),
    });
  },
}));
</script>
