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
  <span class="inline-flex flex-wrap items-center gap-y-1">
    <i18n-t
      v-if="link.paused_by && link.paused_at_us"
      keypath="autoresolve.saved.startsFrom.pausedBy"
      tag="span"
      scope="global"
      class="wrap-anywhere"
    >
      <template #name>{{ link.paused_by }}</template>
      <template #time>
        <OTimeCell
          :value="link.paused_at_us"
          unit="us"
          mode="relative"
          :timezone="store.state.timezone"
        />
      </template>
    </i18n-t>
    <span v-else>{{ t("autoresolve.saved.startsFrom.paused") }}</span>
    <template v-if="link.approved_by && link.approved_at_us">
      <span aria-hidden="true">·</span>
      <span class="wrap-anywhere">
        {{
          t("autoresolve.saved.startsFrom.thenAttachedBy", {
            name: raw(link.approved_by),
            time: autoresolveTime(link.approved_at_us, dateFormat),
          })
        }}
      </span>
    </template>
  </span>
</template>

<script setup lang="ts">
import { useStore } from "vuex";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import type { AutoResolveSavedTrigger } from "@/services/autoresolve";
import { raw, useI18nTyped } from "@/types/i18n";
import { autoresolveTime } from "@/utils/autoresolve/autoresolveText";

defineProps<{
  /** A link that is switched off; without `paused_by` it only says Paused. */
  link: Pick<
    AutoResolveSavedTrigger,
    "paused_by" | "paused_at_us" | "approved_by" | "approved_at_us"
  >;
  /** How the page writes the day the link was attached. */
  dateFormat: string;
}>();

const { t } = useI18nTyped();
const store = useStore();
</script>
