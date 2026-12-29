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
  <div data-test="oncall-mobile-row">
    <OnCallReachRow :label="t('oncall.mobileTitle')" icon="phone-iphone">
      <template #value>
        <OText
          v-if="devicesRead.isError.value"
          variant="meta"
          data-test="oncall-mobile-load-failed"
        >
          {{ t("oncall.devicesLoadFailed") }}
        </OText>
        <OText v-else-if="!devices.length" variant="meta">{{ t("oncall.mobileHint") }}</OText>
      </template>
      <template #action>
        <OButton variant="outline" size="xs" data-test="oncall-mobile-add" @click="open = true">
          {{ t("oncall.mobileAddPhone") }}
        </OButton>
      </template>
    </OnCallReachRow>
    <OnCallDeviceList
      v-if="devices.length"
      :devices="devices"
      :busy="testing"
      @test="sendTest"
      @remove="remove"
    />
    <OnCallAddPhoneDialog v-model:open="open" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useStore } from "vuex";
import { useMutation, useQuery } from "@tanstack/vue-query";

import OnCallAddPhoneDialog from "@/components/oncall/OnCallAddPhoneDialog.vue";
import OnCallDeviceList from "@/components/oncall/OnCallDeviceList.vue";
import OnCallReachRow from "@/components/oncall/OnCallReachRow.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import {
  deleteMyDeviceMutation,
  myDevicesQuery,
  testMyDeviceMutation,
} from "@/services/oncall.queries";
import type { DeviceView } from "@/ts/interfaces/oncall";
import { raw, useI18nTyped } from "@/types/i18n";
import { deviceTestResultKey, pairingRefusalOf, testPolls } from "@/utils/oncall";

const TEST_POLL_MS = 5_000;
const TEST_WAIT_MS = 120_000;

const { t } = useI18nTyped();
const store = useStore();
const orgId = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
const open = ref(false);
const testing = ref<string | null>(null);
/** Each tested phone's install id, and until when the list is read again for it. */
const waits = ref<Record<string, number>>({});

const devicesRead = useQuery(() => {
  const pending = waits.value;
  return {
    ...myDevicesQuery(orgId.value),
    enabled: !!orgId.value,
    refetchInterval: (query: { state: { data?: DeviceView[] } }) =>
      testPolls(pending, query.state.data ?? [], Date.now()) ? TEST_POLL_MS : false,
  };
});
const devices = computed(() => devicesRead.data.value ?? []);

const testWrite = useMutation(() => testMyDeviceMutation(orgId.value));
const removeWrite = useMutation(() => deleteMyDeviceMutation(orgId.value));

async function sendTest(device: DeviceView) {
  const name = raw(device.device_name);
  testing.value = device.install_id;
  try {
    const { data } = await testWrite.mutateAsync(device.install_id);
    if (data.relay_status === "accepted") {
      waits.value = { ...waits.value, [device.install_id]: Date.now() + TEST_WAIT_MS };
    }
    toast({
      variant: data.relay_status === "accepted" ? "success" : "error",
      message: t(deviceTestResultKey(data.relay_status), { device: name }),
    });
  } catch (err: unknown) {
    const refusal = pairingRefusalOf(err);
    const message =
      refusal === "device_disabled"
        ? t("oncall.deviceTestDisabled", { device: name })
        : refusal === "push_off"
          ? t("oncall.deviceTestPushOff")
          : t("oncall.deviceTestFailed", { device: name });
    toast({ variant: "error", message });
  } finally {
    testing.value = null;
  }
}

async function remove(device: DeviceView) {
  const name = raw(device.device_name);
  try {
    await removeWrite.mutateAsync(device.install_id);
    toast({ variant: "success", message: t("oncall.deviceRemoved", { device: name }) });
  } catch {
    toast({ variant: "error", message: t("oncall.deviceRemoveFailed", { device: name }) });
  }
}

/// Forced by the page's refresh, so a phone never shows a stale status.
async function refresh() {
  await devicesRead.refetch();
}

defineExpose({ refresh });
</script>
