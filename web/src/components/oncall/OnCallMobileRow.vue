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
        <OText variant="meta">{{ t("oncall.mobileHint") }}</OText>
      </template>
      <template #action>
        <OButton variant="outline" size="xs" data-test="oncall-mobile-add" @click="open = true">
          {{ t("oncall.mobileAddPhone") }}
        </OButton>
      </template>
    </OnCallReachRow>
    <OnCallAddPhoneDialog v-model:open="open" />
  </div>
</template>

<script setup lang="ts">
import { ref } from "vue";

import OnCallAddPhoneDialog from "@/components/oncall/OnCallAddPhoneDialog.vue";
import OnCallReachRow from "@/components/oncall/OnCallReachRow.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import { useI18nTyped } from "@/types/i18n";

const { t } = useI18nTyped();
const open = ref(false);
</script>
