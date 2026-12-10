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

<!-- What version `n` of a saved AutoResolve changed against the version before it. -->
<template>
  <div
    class="rounded-default bg-surface-subtle flex flex-col gap-3 p-3"
    data-test="autoresolve-version-changes"
  >
    <OInlineNotice
      v-if="error"
      variant="error"
      wrap
      :text="errorText"
      data-test="autoresolve-version-changes-error"
    />
    <OSkeleton v-else-if="!changes" class="h-12 w-full" />
    <template v-else>
      <div v-if="changes.goal" class="grid gap-3 md:grid-cols-2">
        <div class="flex min-w-0 flex-col gap-1">
          <span class="text-text-secondary text-xs font-semibold">
            {{ t("autoresolve.saved.versions.goalBefore") }}
          </span>
          <span
            class="wrap-anywhere whitespace-pre-wrap"
            data-test="autoresolve-version-goal-before"
            >{{ changes.goal.before }}</span
          >
        </div>
        <div class="flex min-w-0 flex-col gap-1">
          <span class="text-text-secondary text-xs font-semibold">
            {{ t("autoresolve.saved.versions.goalAfter") }}
          </span>
          <span
            class="wrap-anywhere whitespace-pre-wrap"
            data-test="autoresolve-version-goal-after"
            >{{ changes.goal.after }}</span
          >
        </div>
      </div>
      <div
        v-if="changes.added.length"
        class="flex flex-wrap items-center gap-x-2 gap-y-1"
        data-test="autoresolve-version-mcps-added"
      >
        <span class="text-text-secondary text-xs font-semibold">
          {{ t("autoresolve.saved.versions.mcpsAdded") }}
        </span>
        <OTag
          v-for="name in changes.added"
          :key="name"
          variant="success-soft"
          size="sm"
          :label="raw(name)"
        />
      </div>
      <div
        v-if="changes.removed.length"
        class="flex flex-wrap items-center gap-x-2 gap-y-1"
        data-test="autoresolve-version-mcps-removed"
      >
        <span class="text-text-secondary text-xs font-semibold">
          {{ t("autoresolve.saved.versions.mcpsRemoved") }}
        </span>
        <OTag
          v-for="name in changes.removed"
          :key="name"
          variant="error-soft"
          size="sm"
          :label="raw(name)"
        />
      </div>
      <span
        v-if="!changes.goal && !changes.added.length && !changes.removed.length"
        class="text-text-secondary text-xs"
        data-test="autoresolve-version-no-changes"
      >
        {{ t("autoresolve.saved.versions.noChanges", { version: versionText(n - 1, t) }) }}
      </span>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useQuery } from "@tanstack/vue-query";
import OTag from "@/lib/core/Badge/OTag.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import { autoresolveErrorMessage } from "@/services/autoresolve";
import { autoresolveSavedVersionQuery } from "@/services/autoresolve.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { versionText } from "@/utils/autoresolve/autoresolveText";

const props = defineProps<{
  autoresolveId: string;
  /** A version after the first, so there is one before it. */
  n: number;
}>();

const { t } = useI18nTyped();
const orgId = useOrgId();

const version = useQuery(() =>
  Object.assign(autoresolveSavedVersionQuery(orgId.value, props.autoresolveId, props.n), {
    enabled: !!orgId.value,
  }),
);
const before = useQuery(() =>
  Object.assign(autoresolveSavedVersionQuery(orgId.value, props.autoresolveId, props.n - 1), {
    enabled: !!orgId.value,
  }),
);

const error = computed(() => version.error.value ?? before.error.value);
const errorText = computed<I18nText>(
  () => raw(autoresolveErrorMessage(error.value)) || t("autoresolve.saved.versions.changesFailed"),
);

// An MCP is the same one by its id; a rename alone is no change of the version.
const changes = computed(() => {
  const now = version.data.value;
  const was = before.data.value;
  if (!now || !was) return null;
  const had = new Set(was.connections.map((c) => c.id));
  const has = new Set(now.connections.map((c) => c.id));
  return {
    goal: now.goal === was.goal ? null : { before: was.goal, after: now.goal },
    added: now.connections.filter((c) => !had.has(c.id)).map((c) => c.name),
    removed: was.connections.filter((c) => !has.has(c.id)).map((c) => c.name),
  };
});
</script>
