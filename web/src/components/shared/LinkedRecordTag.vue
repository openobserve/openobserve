<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- A link from a case or incident to another record: its escalation, continuation or recurrence. -->
<script setup lang="ts">
import { computed, reactive } from "vue";
import { RouterLink, useRoute, useRouter, type RouteLocationRaw } from "vue-router";
import { useStore } from "vuex";
import { useQueryClient } from "@tanstack/vue-query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { incidentQuery } from "@/services/incidents.queries";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { linkText, type LinkKey } from "@/utils/security/caseGrouping";

const props = withDefaults(
  defineProps<{
    /** What the linked records are: incidents on a case, cases on an incident. */
    kind: "incident" | "case";
    ids: string[];
    /** A continuation or recurrence names the one record; without it the chip counts escalations. */
    relation?: LinkKey;
    /** The first record's title, when the page has it loaded. */
    title?: string | null;
    /** Replaces the tooltip when the label names something other than the record's title. */
    tip?: I18nText | null;
    size?: "xs" | "sm";
  }>(),
  { relation: undefined, title: null, tip: null, size: "xs" },
);

const { t } = useI18nTyped();
const store = useStore();
const route = useRoute();
const router = useRouter();
const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");

const first = computed(() => props.ids[0] ?? "");
const n = computed(() => props.ids.length);
const escalation = computed<LinkKey>(() =>
  props.kind === "incident" ? "escalatedTo" : "escalatedFrom",
);
const label = computed<I18nText>(() => {
  if (props.relation) return linkText(t, props.relation, props.title);
  return props.kind === "incident"
    ? t("siem.cases.linkedIncident", { n: n.value }, n.value)
    : t("alerts.incidents.linkedCase", { n: n.value }, n.value);
});
const tip = computed<I18nText>(() => {
  if (props.tip) return props.tip;
  if (props.relation) return label.value;
  if (n.value === 1) return linkText(t, escalation.value, props.title);
  return props.kind === "incident"
    ? t("siem.cases.linkedIncidentTip", { n: n.value })
    : t("alerts.incidents.linkedCaseTip", { n: n.value });
});
// On the cases page a case link keeps the list's filters and only swaps the open case.
function targetOf(id: string): RouteLocationRaw {
  if (props.kind === "incident")
    return { name: "incidentDetail", params: { id }, query: { org_identifier: org.value } };
  const query =
    route?.name === "securityCases" ? { ...route.query } : { org_identifier: org.value };
  return { name: "securityCases", query: { ...query, case: id } };
}
const open = (id: string) => void router.push(targetOf(id));

const MAX_LISTED = 10;
const listed = computed(() => props.ids.slice(0, MAX_LISTED));
const more = computed(() => props.ids.length - listed.value.length);
const queryClient = useQueryClient();
/** A record's loaded title, null when its read failed; kept for the tag's life so a reopen reads nothing. */
const titles = reactive(new Map<string, string | null>());
const pending = new Set<string>();
function loadTitles(opened: boolean) {
  if (!opened) return;
  for (const id of listed.value) {
    if (typeof titles.get(id) === "string" || pending.has(id)) continue;
    pending.add(id);
    titles.delete(id);
    void queryClient
      .fetchQuery(incidentQuery(org.value, id))
      .then((record) => titles.set(id, record?.title ?? ""))
      .catch(() => titles.set(id, null))
      .finally(() => pending.delete(id));
  }
}
const untitled = (): I18nText =>
  props.kind === "incident" ? t("overview.untitledIncident") : t("siem.overview.untitledCase");
const unavailable = (): I18nText =>
  props.kind === "incident"
    ? t("siem.cases.linkedIncidentUnavailable")
    : t("alerts.incidents.linkedCaseUnavailable");
/** Each listed record with its name; a null name is still loading. */
const entries = computed(() =>
  listed.value.map((id) => {
    if (!titles.has(id)) return { id, name: null };
    const title = titles.get(id)?.trim();
    if (title === undefined) return { id, name: unavailable() };
    return { id, name: title ? raw(title) : untitled() };
  }),
);
const test = computed(() => props.relation ?? props.kind);
</script>

<template>
  <ODropdown
    v-if="n > 1"
    side="bottom"
    align="start"
    content-class="max-h-[60vh] w-[min(24rem,calc(100vw-1.5rem))] overflow-y-auto"
    @update:open="loadTitles"
  >
    <template #trigger>
      <OButton
        variant="cell"
        class="w-auto! max-w-full shrink-0"
        :aria-label="tip"
        :data-test="`linked-${test}-menu`"
        @click.stop
      >
        <OTag
          variant="primary-outline"
          icon="link"
          :size="size"
          class="max-w-full"
          :data-test="`linked-${test}-tag`"
        >
          <span class="min-w-0 truncate">{{ label }}</span>
          <OTooltip :content="tip" />
        </OTag>
      </OButton>
    </template>
    <ODropdownItem
      v-for="entry in entries"
      :key="entry.id"
      icon-left="link"
      :data-test="`linked-${test}-item-${entry.id}`"
      @select="open(entry.id)"
    >
      <OTruncatedText v-if="entry.name" class="min-w-0 flex-1">{{ entry.name }}</OTruncatedText>
      <span v-else class="flex h-5 min-w-0 flex-1 items-center">
        <OSkeleton type="text" animation="none" class="h-3 w-3/4" />
        <span class="sr-only">{{ t("common.loading") }}</span>
      </span>
    </ODropdownItem>
    <OText
      v-if="more > 0"
      as="p"
      variant="meta"
      class="px-3 py-1.5"
      :data-test="`linked-${test}-more`"
    >
      {{ t("siem.cases.close.andMore", { n: more }) }}
    </OText>
  </ODropdown>
  <RouterLink
    v-else-if="first"
    :to="targetOf(first)"
    class="inline-flex max-w-full"
    :class="relation ? 'min-w-0' : 'shrink-0'"
    :aria-label="tip"
    :data-test="`linked-${test}-link`"
    @click.stop
  >
    <OTag
      variant="primary-outline"
      icon="link"
      :size="size"
      class="max-w-full"
      :data-test="`linked-${test}-tag`"
    >
      <span class="min-w-0 truncate">{{ label }}</span>
      <OTooltip :content="tip" />
    </OTag>
  </RouterLink>
</template>
