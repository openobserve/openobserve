<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- The hunts a case's evidence came from; the snapshots stay on the hunt, behind Security read. -->
<script setup lang="ts">
import { computed } from "vue";
import { RouterLink } from "vue-router";
import { useI18nTyped } from "@/types/i18n";
import OTag from "@/lib/core/Badge/OTag.vue";
import type { TimelineEntry } from "@/utils/security/cases";

const props = defineProps<{ events: TimelineEntry[]; orgId: string }>();
const { t } = useI18nTyped();

interface HuntGroup {
  huntId: string;
  name: string;
  bookmarks: { id: string; stream: string; at: string }[];
}

const groups = computed<HuntGroup[]>(() => {
  const byHunt = new Map<string, HuntGroup>();
  for (const e of props.events) {
    if (e.key !== "huntBookmark") continue;
    const huntId = String(e.params.huntId ?? "");
    if (!huntId) continue;
    const group = byHunt.get(huntId) ?? {
      huntId,
      name: String(e.params.hunt || huntId),
      bookmarks: [],
    };
    const id = String(e.params.bookmarkId ?? "");
    if (!group.bookmarks.some((b) => id && b.id === id)) {
      group.bookmarks.push({ id, stream: String(e.params.stream ?? ""), at: String(e.params.at) });
    }
    byHunt.set(huntId, group);
  }
  return [...byHunt.values()];
});
</script>

<template>
  <section
    v-if="groups.length"
    class="border-border-default rounded-surface flex flex-col gap-2 border p-3"
    data-test="security-case-hunt-evidence"
  >
    <h3 class="text-text-heading text-sm font-semibold">
      {{ t("siem.hunts.caseEvidence.title") }}
    </h3>
    <div
      v-for="g in groups"
      :key="g.huntId"
      class="flex flex-col gap-1"
      :data-test="`security-case-hunt-evidence-${g.huntId}`"
    >
      <RouterLink
        :to="{ name: 'securityHunts', query: { org_identifier: orgId } }"
        class="text-text-link text-sm font-medium hover:underline"
        >{{ g.name }}</RouterLink
      >
      <span class="text-text-secondary text-xs">{{
        t("siem.hunts.caseEvidence.bookmarks", { n: g.bookmarks.length }, g.bookmarks.length)
      }}</span>
      <div class="flex flex-wrap gap-1">
        <OTag
          v-for="(b, i) in g.bookmarks"
          :key="b.id || i"
          variant="default-soft"
          size="xs"
          class="font-mono"
          >{{ b.stream }} · {{ b.at }}</OTag
        >
      </div>
    </div>
  </section>
</template>
