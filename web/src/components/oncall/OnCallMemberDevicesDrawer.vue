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
  <ODrawer
    :open="open"
    size="md"
    :title="t('oncall.memberPhonesTitle', { name: raw(name) })"
    data-test="oncall-member-devices-drawer"
    @update:open="(value: boolean) => emit('update:open', value)"
  >
    <OInnerLoading v-if="devicesRead.isPending.value" showing />
    <OText
      v-else-if="devicesRead.isError.value"
      variant="meta"
      data-test="oncall-member-devices-load-failed"
    >
      {{ t("oncall.devicesLoadFailed") }}
    </OText>
    <OText v-else-if="!devices.length" variant="meta" data-test="oncall-member-devices-empty">
      {{ t("oncall.memberPhonesEmpty") }}
    </OText>
    <OnCallDeviceList v-else :devices="devices" @remove="remove" />
  </ODrawer>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "vuex";
import { useMutation, useQuery } from "@tanstack/vue-query";

import OnCallDeviceList from "@/components/oncall/OnCallDeviceList.vue";
import OText from "@/lib/core/Typography/OText.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OInnerLoading from "@/lib/feedback/InnerLoading/OInnerLoading.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import { deleteMemberDeviceMutation, memberDevicesQuery } from "@/services/oncall.queries";
import type { DeviceView } from "@/ts/interfaces/oncall";
import { raw, useI18nTyped } from "@/types/i18n";

const props = defineProps<{
  open: boolean;
  userEmail: string;
  /** The member's display name, for the title. */
  name: string;
}>();

const emit = defineEmits<{ "update:open": [value: boolean] }>();

const { t } = useI18nTyped();
const store = useStore();
const orgId = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");

const devicesRead = useQuery(() =>
  Object.assign(memberDevicesQuery(orgId.value, props.userEmail), {
    enabled: props.open && !!orgId.value && !!props.userEmail,
  }),
);
const devices = computed(() => devicesRead.data.value ?? []);

const removeWrite = useMutation(() => deleteMemberDeviceMutation(orgId.value, props.userEmail));

async function remove(device: DeviceView) {
  const name = raw(device.device_name);
  try {
    await removeWrite.mutateAsync(device.install_id);
    toast({ variant: "success", message: t("oncall.deviceRemoved", { device: name }) });
  } catch {
    toast({ variant: "error", message: t("oncall.deviceRemoveFailed", { device: name }) });
  }
}
</script>
