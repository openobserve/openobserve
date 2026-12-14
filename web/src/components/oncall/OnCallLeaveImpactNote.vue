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
    v-if="impact && (impact.deleted_teams.length || impact.left_empty.length)"
    class="mt-2 flex flex-col gap-1"
    data-test="oncall-leave-impact"
  >
    <OText
      v-if="impact.deleted_teams.length"
      variant="body"
      data-test="oncall-leave-impact-deleted"
    >
      {{
        t("oncall.leaveImpactDeletes", {
          teams: raw(listInLocale(impact.deleted_teams, locale)),
        })
      }}
    </OText>
    <template v-if="impact.left_empty.length">
      <OText variant="body">{{ t("oncall.leaveImpactLeavesEmpty") }}</OText>
      <ul class="flex list-disc flex-col gap-0.5 ps-5" data-test="oncall-leave-impact-empty">
        <li v-for="entry in impact.left_empty" :key="entry.team">
          <template v-if="reasonNamesTeam(entry.reason, entry.team)">
            <OText as="span" variant="meta">{{ entry.reason }}</OText>
          </template>
          <template v-else>
            <OText as="span" variant="body-strong">{{ entry.team }}</OText>
            <OText as="span" variant="meta">: {{ entry.reason }}</OText>
          </template>
        </li>
      </ul>
    </template>
  </div>
</template>

<script setup lang="ts">
import OText from "@/lib/core/Typography/OText.vue";
import type { OnCallLeaveImpact } from "@/ts/interfaces/oncall";
import { raw, useI18nTyped } from "@/types/i18n";
import { listInLocale, reasonNamesTeam } from "@/utils/oncall";

defineProps<{ impact: OnCallLeaveImpact | null }>();

const { t, locale } = useI18nTyped();
</script>
