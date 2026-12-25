<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<script setup lang="ts">
import { computed } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { CaseSla } from "@/services/securityCases";
import { SLA_VARIANT, slaBadge, spanText } from "@/utils/security/caseQueue";
import { securityTime } from "@/utils/security/time";

const props = defineProps<{
  sla?: CaseSla | null;
  /** Milliseconds; the page's ticking clock, so every badge ages together. */
  now: number;
}>();

const { t } = useI18nTyped();
const badge = computed(() => (props.sla ? slaBadge(props.sla, props.now) : null));
const tip = computed(() =>
  props.sla
    ? t(props.sla.clock === "ack" ? "siem.queue.sla.ackBy" : "siem.queue.sla.resolveBy", {
        time: raw(securityTime(props.sla.due_at / 1000)),
      })
    : null,
);
</script>

<template>
  <OTag
    v-if="sla && badge"
    :variant="SLA_VARIANT[sla.state]"
    size="xs"
    :data-test="`security-case-sla-${sla.state}`"
    >{{ t(badge.key, { age: raw(spanText(badge.minutes)) }) }}
    <OTooltip v-if="tip" side="top" :content="tip" />
  </OTag>
  <span v-else class="text-text-secondary" data-test="security-case-sla-none">{{ raw("—") }}</span>
</template>
