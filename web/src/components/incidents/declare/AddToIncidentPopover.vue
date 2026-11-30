<template>
  <OPopover
    open
    align="end"
    :anchor="anchor"
    :aria-label="title"
    :hide-when-detached="false"
    :close-on-scroll="false"
    @focus-outside.prevent
    content-class="w-75"
    @update:open="!$event && close()"
  >
    <div class="flex flex-col gap-2 p-3" data-test="add-to-incident-popover">
      <h2 class="text-text-heading text-compact font-semibold">{{ title }}</h2>
      <OInput
        type="textarea"
        :rows="2"
        :model-value="note"
        size="sm"
        :placeholder="t('alerts.incidents.declare.oneLine')"
        :input-attrs="{
          'aria-label': t('alerts.incidents.declare.timelineNote'),
          maxlength: 1000,
        }"
        data-test="add-to-incident-note"
        @update:model-value="note = String($event).replace(/[\r\n]+/g, ' ')"
        @keydown.enter.prevent="submit"
      />
      <OSelect
        v-if="captures.length > 1"
        :model-value="index"
        :options="captureOptions(captures, t)"
        :label="t('alerts.incidents.declare.attachedQuery')"
        data-test="add-to-incident-query-choice"
        @update:model-value="chooseQuery"
      />
      <p class="text-text-secondary flex items-center gap-2 text-xs tabular-nums">
        <OIcon name="attach-file" size="sm" />
        {{ t("alerts.incidents.declare.captureWindow", { from: start, to: end }) }}
      </p>
      <p v-if="errorMessage" class="text-badge-error-soft-text text-compact" role="alert">
        {{ errorMessage }}
      </p>
      <div class="flex justify-end gap-2">
        <OButton variant="ghost" size="sm-action" data-test="add-to-incident-cancel" @click="close">
          {{ t("common.cancel") }}
        </OButton>
        <OButton
          variant="primary"
          size="sm-action"
          :loading="mutation.isPending.value"
          data-test="add-to-incident-submit"
          @click="submit"
        >
          {{ t("alerts.incidents.declare.addToTimeline") }}
        </OButton>
      </div>
    </div>
  </OPopover>
</template>

<script setup lang="ts">
import { useMutation } from "@tanstack/vue-query";
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import { addIncidentContextMutation } from "@/services/incidents.queries";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import type { IncidentCapture } from "@/utils/incidents/declare/capture";
import { getUUID } from "@/utils/uuid";
import { captureOptions, incidentTime, incidentWriteError } from "./declarePresentation";

const props = defineProps<{
  org: string;
  id: string;
  displayId: string;
  captures: IncidentCapture[];
  anchor?: HTMLElement;
}>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18nTyped();
const router = useRouter();
const store = useStore();
const key = getUUID();
const capturedAt = Date.now() * 1000;
const title = computed(() => t("alerts.incidents.declare.addTo", { incident: props.displayId }));
const index = ref(0);
const source = computed(() => props.captures[index.value].source);
const clock = (us: number) => incidentTime(us, store.state.timezone || "UTC").toFormat("HH:mm");
const start = computed(() => clock(source.value.target.start_us));
const end = computed(() => clock(capturedAt));
const note = ref("");
const errorMessage = ref<I18nText>();
const mutation = useMutation(() => addIncidentContextMutation(props.org, props.id));

function chooseQuery(value: unknown) {
  if (typeof value === "number" && props.captures[value]) index.value = value;
}

function close() {
  emit("close");
}

async function submit() {
  if (mutation.isPending.value) return;
  errorMessage.value = undefined;
  try {
    const result = await mutation.mutateAsync({
      body: {
        ...source.value,
        target: { ...source.value.target, end_us: capturedAt },
        note: note.value.trim() || undefined,
      },
      key,
    });
    emit("close");
    toast({
      variant: "success",
      message: t("alerts.incidents.declare.added", { incident: props.displayId }),
      action: {
        label: t("alerts.incidents.declare.openIncident"),
        handler: () =>
          void router.push({
            name: "incidentDetail",
            params: { id: props.id },
            query: { org_identifier: props.org, view: "respond", context: result.context_id },
          }),
      },
    });
  } catch (error) {
    errorMessage.value = incidentWriteError(error, t);
  }
}
</script>
