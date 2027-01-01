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

<!-- The report in its card, with an index of its sections beside it, or above it when narrow. -->
<template>
  <div class="@container min-w-0">
    <div class="flex flex-col items-stretch gap-4 @3xl:flex-row @3xl:items-start @3xl:gap-5">
      <nav
        v-if="sections.length > 1"
        data-test="rca-report-index"
        :aria-label="t('alerts.incidents.rcaLight.reportSections')"
        class="flex shrink-0 flex-col gap-1 @3xl:sticky @3xl:top-0 @3xl:w-52"
      >
        <span class="text-text-heading px-2.5 pb-1 text-sm font-semibold">
          {{ t("alerts.incidents.rcaLight.onThisReport") }}
        </span>
        <ol
          class="m-0 flex list-none flex-row flex-wrap gap-0.5 p-0 @3xl:flex-col @3xl:flex-nowrap"
        >
          <li v-for="(title, idx) in sections" :key="idx">
            <OButton
              data-test="rca-report-index-item"
              variant="ghost-neutral"
              size="sm"
              class="aria-[current=true]:bg-surface-subtle aria-[current=true]:text-text-heading h-auto! min-h-8.5 justify-start py-1.5 text-start wrap-anywhere whitespace-normal! aria-[current=true]:font-semibold @3xl:w-full"
              :aria-current="active === idx ? 'true' : undefined"
              @click="go(idx)"
            >
              {{ title }}
            </OButton>
          </li>
        </ol>
      </nav>
      <div class="rounded-default border-border-default bg-surface-base min-w-0 flex-1 border p-4">
        <div v-if="$slots.actions" class="mb-2 flex items-center"><slot name="actions" /></div>
        <div ref="contentEl" class="max-w-215">
          <RcaReportContent :html="html" :is-dark-mode="isDarkMode" />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import { useI18nTyped } from "@/types/i18n";
import RcaReportContent from "./RcaReportContent.vue";

const props = defineProps<{
  /** Sanitized report HTML from renderRcaReport. */
  html: string;
  isDarkMode: boolean;
}>();

const { t } = useI18nTyped();

const contentEl = ref<HTMLElement | null>(null);
const sections = ref<string[]>([]);
const active = ref(0);
let headings: HTMLElement[] = [];
let observer: IntersectionObserver | null = null;

const observe = () => {
  observer?.disconnect();
  if (typeof IntersectionObserver === "undefined") return;
  const visible = new Map<Element, boolean>();
  // Each callback carries only the headings that changed; the topmost visible one is current.
  observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => visible.set(entry.target, entry.isIntersecting));
      const index = headings.findIndex((heading) => visible.get(heading));
      if (index >= 0) active.value = index;
    },
    { rootMargin: "0% 0% -70% 0%" },
  );
  headings.forEach((heading) => observer?.observe(heading));
};

const readSections = async () => {
  await nextTick();
  headings = [...(contentEl.value?.querySelectorAll<HTMLElement>("h2") ?? [])];
  sections.value = headings.map((heading) => heading.textContent?.trim() ?? "");
  active.value = 0;
  observe();
};

const go = (index: number) => {
  active.value = index;
  const heading = headings[index];
  if (!heading) return;
  heading.scrollIntoView({ block: "start", behavior: "smooth" });
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
};

onMounted(readSections);
watch(() => props.html, readSections);
onBeforeUnmount(() => observer?.disconnect());
</script>
