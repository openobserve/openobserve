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
  <ul class="flex flex-col" data-test="oncall-device-list">
    <li
      v-for="device in devices"
      :key="device.install_id"
      class="border-border-subtle flex flex-col gap-1 border-b py-2 last:border-b-0"
      data-test="oncall-device"
    >
      <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
        <OText variant="body-strong" as="span">{{ raw(device.device_name) }}</OText>
        <OText variant="meta">
          {{
            device.device_type === "tablet"
              ? t("oncall.deviceKindTablet")
              : t("oncall.deviceKindPhone")
          }}
        </OText>
        <OText variant="meta">{{ raw(osOf(device)) }}</OText>
        <OTag
          v-if="deviceStatus(device, t)"
          :variant="deviceStatus(device, t)?.variant"
          size="sm"
          :data-test="`oncall-device-status-${device.install_id}`"
        >
          {{ deviceStatus(device, t)?.label }}
        </OTag>
        <span v-if="!readonly" class="ms-auto flex items-center gap-1">
          <OButton
            v-if="!phoneOff(device)"
            variant="outline"
            size="xs"
            :loading="busy === device.install_id"
            :data-test="`oncall-device-test-${device.install_id}`"
            @click="$emit('test', device)"
          >
            {{ t("oncall.deviceSendTest") }}
          </OButton>
          <OButton
            v-if="confirming !== device.install_id"
            variant="ghost-destructive"
            size="xs"
            :data-test="`oncall-device-remove-${device.install_id}`"
            @click="confirming = device.install_id"
          >
            {{ t("oncall.deviceRemove") }}
          </OButton>
        </span>
      </div>
      <OText v-if="phoneOff(device) && !readonly" variant="meta">
        {{ t("oncall.deviceOffHint") }}
      </OText>
      <OText
        v-if="reachLine(device, t)"
        variant="meta"
        :class="{ 'text-status-warning-text': device.not_loud }"
      >
        {{ reachLine(device, t) }}
      </OText>
      <OText v-if="signOutLine(device, nowMicros, t)" variant="meta">
        {{ signOutLine(device, nowMicros, t) }}
      </OText>
      <OText v-if="staleLine(device, nowMicros, t)" variant="meta">
        {{ staleLine(device, nowMicros, t) }}
      </OText>
      <div
        v-if="confirming === device.install_id"
        class="flex flex-wrap items-center gap-2"
        :data-test="`oncall-device-remove-ask-${device.install_id}`"
      >
        <OText variant="body" as="span">
          {{ t("oncall.deviceRemoveAsk", { device: raw(device.device_name) }) }}
        </OText>
        <OButton
          variant="outline-destructive"
          size="xs"
          :data-test="`oncall-device-remove-yes-${device.install_id}`"
          @click="remove(device)"
        >
          {{ t("oncall.deviceRemove") }}
        </OButton>
        <OButton
          variant="ghost"
          size="xs"
          :data-test="`oncall-device-remove-no-${device.install_id}`"
          @click="confirming = null"
        >
          {{ t("oncall.cancel") }}
        </OButton>
      </div>
    </li>
  </ul>
</template>

<script setup lang="ts">
import { ref } from "vue";

import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import { useOnCallClock } from "@/composables/useOnCallClock";
import type { DeviceView } from "@/ts/interfaces/oncall";
import { raw, useI18nTyped } from "@/types/i18n";
import { deviceStatus, phoneOff, reachLine, signOutLine, staleLine } from "@/utils/oncall";

defineProps<{
  devices: DeviceView[];
  /** Only the owner may test or remove a phone; an admin's view offers neither. */
  readonly?: boolean;
  /** The install a test is running for. */
  busy?: string | null;
}>();

const emit = defineEmits<{
  test: [device: DeviceView];
  remove: [device: DeviceView];
}>();

const { t } = useI18nTyped();
const nowMicros = useOnCallClock();
const confirming = ref<string | null>(null);

/// The app sends the OS with its name ("Android 15"); an older app sent none.
const osOf = (device: DeviceView) =>
  device.os_version || (device.platform === 1 ? "iOS" : "Android");

function remove(device: DeviceView) {
  confirming.value = null;
  emit("remove", device);
}
</script>
