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

<script setup lang="ts">
import { watch } from "vue";
import { useStore } from "vuex";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { useI18nTyped } from "@/types/i18n";
import { ssoLinkMinutes } from "@/utils/ssoLink";
import SsoCodeFields from "./SsoCodeFields.vue";
import { useSsoCode } from "./useSsoCode";

// Mounted only while an accept asks for the code, so each open starts a fresh attempt.
const props = defineProps<{ org: string; email: string }>();
const emit = defineEmits<{ close: []; joined: [location: string | undefined] }>();

const store = useStore();
const { t } = useI18nTyped();
const code = useSsoCode(ssoLinkMinutes(store.state.zoConfig));

watch(
  () => code.phase,
  (phase) => {
    if (phase === "success") emit("joined", code.location);
  },
);
</script>

<template>
  <ODialog
    :open="true"
    size="xs"
    data-test="sso-code-dialog"
    :title="t('login.ssoCode.title')"
    :secondary-button-label="t('invitation.cancel')"
    :primary-button-label="
      code.phase === 'verifying' ? t('login.ssoCode.verifying') : t('login.ssoCode.verifyAndJoin')
    "
    primary-button-data-test="sso-code-dialog-verify"
    :primary-button-disabled="!code.canVerify"
    @update:open="(open: boolean) => !open && emit('close')"
    @click:secondary="emit('close')"
    @click:primary="code.verify()"
  >
    <i18n-t keypath="login.ssoCode.dialogBody" tag="p" class="text-text-body pb-3 text-sm">
      <template #org
        ><b class="text-text-heading">{{ props.org }}</b></template
      >
      <template #email
        ><b class="text-text-heading">{{ props.email }}</b></template
      >
    </i18n-t>
    <SsoCodeFields
      :code="code"
      input-id="sso-code-dialog-input"
      :aria-label="t('login.ssoCode.label')"
    />
  </ODialog>
</template>
