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
  <sup v-if="source" class="ms-px">
    <!-- A footnote reference is an in-page link to its source, so it is an anchor rather than a button -->
    <a
      :href="`#${source.id}`"
      :aria-label="name"
      :class="[LINK_CLASS, HIT_AREA]"
      :data-test="`assistant-claim-${n}`"
      :data-call-id="callId"
      @click="open"
      ><OTooltip :content="tip" />{{ number }}</a
    >
  </sup>
  <sup
    v-else
    aria-hidden="true"
    class="text-text-secondary ms-px"
    :data-test="`assistant-claim-${n}`"
    data-muted=""
    >{{ number }}</sup
  >
</template>

<script setup lang="ts">
import { computed, inject } from "vue";

import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { raw, useI18nTyped } from "@/types/i18n";

import { claimSourcesKey, openSourcesKey, revealElement } from "./evidenceText";

const LINK_CLASS =
  "text-assistant-link rounded-default font-medium no-underline hover:underline focus-visible:outline-focus-ring-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid";

const HIT_AREA =
  "relative max-md:before:absolute max-md:before:top-1/2 max-md:before:left-1/2 max-md:before:size-11 max-md:before:-translate-x-1/2 max-md:before:-translate-y-1/2 max-md:before:content-[''] pointer-coarse:before:absolute pointer-coarse:before:top-1/2 pointer-coarse:before:left-1/2 pointer-coarse:before:size-11 pointer-coarse:before:-translate-x-1/2 pointer-coarse:before:-translate-y-1/2 pointer-coarse:before:content-['']";

const props = defineProps<{
  n: number;
  /** The last number of a collapsed run; the mark then reads "1–3". */
  to?: number;
  callId: string;
}>();

const { t } = useI18nTyped();
const sources = inject(claimSourcesKey, null);
const openSources = inject(openSourcesKey, null);

// A step this view cannot show has no source to go to, so its number stays plain text.
const source = computed(() => sources?.value.get(props.callId) ?? null);
const number = computed(() => raw(props.to ? `${props.n}–${props.to}` : String(props.n)));
const name = computed(() =>
  props.to
    ? t("assistant.claim.sourceRange", { from: props.n, to: props.to })
    : t("assistant.claim.sourceName", { n: props.n, title: source.value?.title ?? raw("") }),
);
const tip = computed(() => (props.to ? name.value : (source.value?.title ?? raw(""))));

// The page keeps its URL: the source is scrolled to and focused in place.
async function open(event: MouseEvent): Promise<void> {
  event.preventDefault();
  if (!source.value) return;
  const id = source.value.id;
  await openSources?.();
  // A just-opened list mounts its items a frame or two later.
  for (let frame = 0; frame < 10 && !document.getElementById(id); frame++) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  const target = document.getElementById(id);
  if (target) revealElement(target);
}
</script>
