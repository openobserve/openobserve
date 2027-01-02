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

<!-- The panel's header actions: follow the run in the assistant, and copy a link. -->
<template>
  <span class="flex shrink-0 items-center gap-1">
    <AssistantIconButton
      v-if="followTarget"
      :icon="assistantGlyph.thread"
      :label="t('alerts.incidents.v8.list.followRun')"
      data-test="incident-list-panel-follow"
      @click="follow"
    />
    <AssistantIconButton
      :icon="assistantGlyph.shareLink"
      :label="t('alerts.incidents.v8.list.shareAnalysis')"
      :done="copied ? t('assistant.message.linkCopied') : undefined"
      confirms
      data-test="incident-list-panel-share"
      @click="share"
    />
  </span>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref } from "vue";
import { useRouter } from "vue-router";
import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { useRcaFollow } from "@/components/ai-assistant/shell/rcaFollow";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { Incident } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { rcaFollowTarget } from "@/utils/incidents/rcaCell";

const COPIED_MS = 2_000;

const props = defineProps<{ org: string; incident: Incident }>();

const { t } = useI18nTyped();
const router = useRouter();

const followTarget = computed(() => rcaFollowTarget(props.incident, props.org));
const follow = (event: MouseEvent) => {
  // Built on use, so a list that never follows a run never builds the assistant runtime.
  if (followTarget.value)
    useRcaFollow().follow(followTarget.value, event.currentTarget as HTMLElement | null);
};

const copied = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
onUnmounted(() => clearTimeout(timer));

const share = async () => {
  const { href } = router.resolve({
    name: "incidentDetail",
    params: { id: props.incident.id },
    query: { org_identifier: props.org, tab: "incidentAnalysis" },
  });
  try {
    await navigator.clipboard.writeText(new URL(href, window.location.origin).toString());
    copied.value = true;
    clearTimeout(timer);
    timer = setTimeout(() => (copied.value = false), COPIED_MS);
  } catch (error: unknown) {
    console.error("Failed to copy the analysis link:", error);
    toast({ variant: "error", message: t("alerts.incidents.v8.list.copyFailed") });
  }
};
</script>
