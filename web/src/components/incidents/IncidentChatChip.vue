<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <div v-if="chat?.length" class="flex min-w-0 flex-wrap items-center gap-2">
    <div
      v-for="entry in chat"
      :key="`${entry.provider}:${entry.channel_id}`"
      class="flex min-w-0 flex-wrap items-center gap-2"
    >
      <OButton
        v-if="entry.url"
        as="a"
        variant="section-chip"
        size="chip"
        icon-left="chat"
        class="max-w-full"
        :href="entry.url"
        target="_blank"
        rel="noopener"
      >
        <span class="min-w-0 wrap-anywhere whitespace-normal">{{ label(entry) }}</span>
      </OButton>
      <OBadge v-else :variant="variants[entry.state]" size="sm" icon="chat">
        <span class="wrap-anywhere whitespace-normal">{{ label(entry) }}</span>
      </OBadge>
      <span
        v-if="entry.state === 'failed' && entry.failure"
        class="text-status-error-text text-xs wrap-anywhere"
      >
        {{
          entry.url
            ? entry.failure
            : t("alerts.incidents.chat.createFailed", { failure: entry.failure })
        }}
      </span>
    </div>
  </div>
</template>

<script setup lang="ts">
import OBadge from "@/lib/core/Badge/OBadge.vue";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import OButton from "@/lib/core/Button/OButton.vue";
import type { IncidentChat } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";

defineProps<{ chat?: readonly IncidentChat[] }>();

const { t } = useI18nTyped();
const variants: Record<IncidentChat["state"], BadgeVariant> = {
  active: "default-outline",
  archived: "default-soft",
  failed: "error-soft",
  detached: "warning-soft",
  restricted: "warning-soft",
};

function label(entry: IncidentChat) {
  const name = entry.channel_name ? `#${entry.channel_name}` : t("alerts.incidents.chat.slack");
  return entry.state === "active"
    ? name
    : t("alerts.incidents.chat.withState", {
        name,
        state: t(`alerts.incidents.chat.state.${entry.state}`),
      });
}
</script>
