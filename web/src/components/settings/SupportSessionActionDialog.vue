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

<!-- The Start and End confirms: both say when the change lands and what it names. -->
<template>
  <ODialog
    v-model:open="dialogOpen"
    size="sm"
    :title="
      kind === 'start'
        ? t('supportSessions.startDialog.title')
        : t('supportSessions.endDialog.title')
    "
    :secondary-button-label="t('common.cancel')"
    :primary-button-label="
      kind === 'start' ? t('supportSessions.start') : t('supportSessions.endDialog.confirm')
    "
    :primary-button-variant="kind === 'start' ? 'primary' : 'destructive'"
    :primary-button-loading="busy"
    :initial-focus="kind === 'start' ? 'primary' : 'secondary'"
    :primary-button-data-test="`support-sessions-${kind}-confirm`"
    :data-test="`support-sessions-${kind}-dialog`"
    @click:secondary="dialogOpen = false"
    @click:primary="confirm"
  >
    <div v-if="request" class="flex flex-col gap-4 text-sm">
      <i18n-t
        v-if="kind === 'start'"
        keypath="supportSessions.startDialog.body"
        tag="p"
        scope="global"
        class="text-text-body m-0"
      >
        <template #time>
          <strong class="font-semibold">{{ clock(request.expires_at) }}</strong>
        </template>
        <template #org>{{ orgName }}</template>
      </i18n-t>
      <i18n-t
        v-else
        keypath="supportSessions.endDialog.body"
        tag="p"
        scope="global"
        class="text-text-body m-0"
      >
        <template #email>
          <strong class="font-semibold">{{ request.email }}</strong>
        </template>
      </i18n-t>
      <dl
        class="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-3.5 gap-y-2 max-md:grid-cols-[auto_minmax(0,1fr)]"
      >
        <dt class="text-text-secondary">{{ t("supportSessions.column.organization") }}</dt>
        <dd class="text-text-heading break-words">{{ orgName }}</dd>
        <dt class="text-text-secondary">{{ t("supportSessions.column.reason") }}</dt>
        <dd class="text-text-heading break-words">{{ request.reason }}</dd>
        <dt class="text-text-secondary">{{ t("supportSessions.startDialog.ends") }}</dt>
        <dd class="text-text-heading">
          {{
            kind === "start"
              ? t("supportSessions.startDialog.endsValue", {
                  time: clock(request.expires_at),
                  left,
                })
              : t("supportSessions.strip.endsValue", { time: clock(request.expires_at), left })
          }}
        </dd>
      </dl>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18nTyped } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { useNow } from "@/composables/useNow";
import type { SupportRequest } from "@/services/support_sessions";
import { clockTime, durationText } from "@/utils/supportSession";

const props = defineProps<{
  open: boolean;
  kind: "start" | "end";
  request: SupportRequest | null;
  orgName: string;
  /** Resolves true once done; the dialog stays open on false. */
  submit: () => Promise<boolean>;
}>();

const emit = defineEmits<{
  (_e: "update:open", _value: boolean): void;
}>();

const { t, locale } = useI18nTyped();
const now = useNow();
const busy = ref(false);

const dialogOpen = computed({
  get: () => props.open,
  set: (value: boolean) => emit("update:open", value),
});

const clock = (us: number) => clockTime(us, now.value, locale.value);
const left = computed(() =>
  props.request ? durationText(t, props.request.expires_at / 1000 - now.value) : "",
);

async function confirm() {
  if (busy.value) return;
  busy.value = true;
  try {
    if (await props.submit()) emit("update:open", false);
  } finally {
    busy.value = false;
  }
}
</script>
