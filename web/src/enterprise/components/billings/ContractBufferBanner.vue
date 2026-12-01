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
  <OBanner
    v-if="overages.length"
    bar
    variant="warning"
    icon="payments"
    data-test="contract-buffer-banner"
  >
    <div
      v-for="overage in overages"
      :key="overage.meter"
      :data-test="`contract-buffer-banner-${overage.meter}`"
    >
      {{
        t("featureLock.bufferOverageLine", {
          meter: meterLabel(overage.meter, t),
          price: overagePrice(overage, t),
          until: raw(usageBlockEnd(overage.until)),
        })
      }}
    </div>
  </OBanner>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "vuex";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { usageBlockEnd } from "@/utils/featureGate";
import { meterLabel, overagePrice, type ContractBufferOverage } from "./contractMeters";

const { t } = useI18nTyped();
const store = useStore();

// The backend lists only limits the org is over while the buffer bills them, so presence is the test.
const overages = computed<ContractBufferOverage[]>(
  () => store.state.zoConfig?.contract_buffer_overages ?? [],
);
</script>
