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

<!-- The standing approvals of one saved AutoResolve, with one Stop that ends them all. -->
<template>
  <div
    class="rounded-surface border-border-default bg-surface-base flex min-w-0 items-start gap-3 border px-3 py-2.5"
    data-test="autoresolve-standing"
    :data-test-value="autoresolveId"
  >
    <OIcon
      :name="confirming ? 'help-outline' : 'autorenew'"
      size="sm"
      class="text-text-secondary mt-0.5 shrink-0"
    />
    <div v-if="confirming" class="flex min-w-0 flex-1 flex-col gap-0.5" role="alert">
      <p class="text-text-heading m-0 text-sm font-semibold">
        {{ t("autoresolve.response.standing.confirmTitle", { nouns }) }}
      </p>
      <p class="text-text-body m-0 text-xs">
        {{ t("autoresolve.response.standing.confirmBody", { nouns }) }}
      </p>
      <OInlineNotice
        v-if="error"
        variant="error"
        wrap
        :text="error"
        data-test="autoresolve-standing-error"
      />
    </div>
    <div v-else-if="variant === 'banner'" class="flex min-w-0 flex-1 flex-col gap-0.5">
      <p class="text-text-heading m-0 text-sm font-semibold wrap-anywhere">
        {{ t("autoresolve.response.standing.title", { nouns, by: approvers, count: countText }) }}
      </p>
      <p class="text-text-secondary m-0 text-xs wrap-anywhere">
        {{ t("autoresolve.response.standing.scope", { mcp: mcps }) }}
      </p>
    </div>
    <ul v-else class="m-0 flex min-w-0 flex-1 list-none flex-col gap-1.5 p-0">
      <li
        v-for="grant in grants"
        :key="grant.id"
        class="flex min-w-0 flex-col gap-0.5"
        data-test="autoresolve-standing-grant"
      >
        <span class="text-text-heading text-sm font-semibold">
          {{ t("autoresolve.response.standing.listTitle", { nouns }) }}
        </span>
        <span class="text-text-secondary text-xs wrap-anywhere">
          {{ grantLine(grant) }}
        </span>
      </li>
    </ul>
    <div class="flex shrink-0 items-center gap-2">
      <template v-if="confirming">
        <OButton
          variant="outline"
          size="sm"
          :disabled="stop.isPending.value"
          data-test="autoresolve-standing-cancel"
          @click="confirming = false"
        >
          {{ t("common.cancel") }}
        </OButton>
        <OButton
          variant="primary"
          size="sm"
          icon-left="stop-circle"
          :loading="stop.isPending.value"
          data-test="autoresolve-standing-stop-confirm"
          @click="onStop"
        >
          {{ t("autoresolve.response.standing.stopAll") }}
        </OButton>
      </template>
      <OButton
        v-else
        variant="outline"
        size="sm"
        icon-left="stop-circle"
        data-test="autoresolve-standing-stop"
        @click="openConfirm"
      >
        {{ t("autoresolve.response.standing.stop") }}
      </OButton>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useMutation } from "@tanstack/vue-query";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import { autoresolveErrorMessage, type AutoResolveStandingGrant } from "@/services/autoresolve";
import { stopAutoResolveStandingMutation } from "@/services/autoresolve.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatTimestampInTimezoneOrLocal } from "@/utils/date";
import { useViewerTimezone } from "@/composables/downtimes/useViewerTimezone";
import { namesSentence } from "@/utils/autoresolve/autoresolveText";
import { entityNoun } from "@/utils/autoresolve/responseText";

const props = withDefaults(
  defineProps<{
    orgId: string;
    autoresolveId: string;
    /** Every grant of that saved AutoResolve; Stop ends them all. */
    grants: readonly AutoResolveStandingGrant[];
    /** `banner` sits on a case's response; `list` names each grant on the saved page. */
    variant?: "banner" | "list";
  }>(),
  { variant: "banner" },
);

const { t } = useI18nTyped();
const timezone = useViewerTimezone();

// The kind every grant's approved run acted on names the noun; mixed or unknown reads generic.
const kind = computed(() => {
  const kinds = new Set(props.grants.map((g) => g.entity_kind ?? null));
  return kinds.size === 1 ? [...kinds][0] : null;
});
const nouns = computed(() => entityNoun(kind.value, 2, t));
const approvers = computed(() =>
  namesSentence(
    [...new Set(props.grants.map((g) => g.approved_by))].map((name) => raw(name)),
    t,
  ),
);
const blocked = computed(() => props.grants.reduce((sum, g) => sum + g.blocked, 0));
const countText = computed(() =>
  blocked.value
    ? t(
        "autoresolve.response.standing.blocked",
        { n: blocked.value, nouns: entityNoun(kind.value, blocked.value, t) },
        blocked.value,
      )
    : t("autoresolve.response.standing.noneYet", { nouns: nouns.value }),
);
const mcps = computed(() =>
  raw([...new Set(props.grants.map((g) => g.connection.name))].join(", ")),
);

const grantLine = (grant: AutoResolveStandingGrant) =>
  t("autoresolve.response.standing.grantLine", {
    mcp: raw(grant.connection.name),
    tool: raw(grant.tool),
    target: raw(grant.target),
    by: raw(grant.approved_by),
    at: raw(formatTimestampInTimezoneOrLocal(grant.granted_at_us, "MMM D, HH:mm", timezone.value)),
    count: t(
      "autoresolve.response.standing.blocked",
      { n: grant.blocked, nouns: entityNoun(grant.entity_kind, grant.blocked, t) },
      grant.blocked,
    ),
  });

const confirming = ref(false);
const error = ref<I18nText | null>(null);
const openConfirm = () => {
  error.value = null;
  confirming.value = true;
};

const stop = useMutation(() => stopAutoResolveStandingMutation(props.orgId));
const onStop = () => {
  error.value = null;
  stop.mutate(props.autoresolveId, {
    onSuccess: () => (confirming.value = false),
    onError: (err: unknown) => {
      error.value =
        raw(autoresolveErrorMessage(err)) || t("autoresolve.response.standing.stopFailed");
    },
  });
};
</script>
