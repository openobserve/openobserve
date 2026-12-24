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
import { computed } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import type { ProtocolCheck, TlsCheckConfig } from "@/types/synthetics";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";

const props = defineProps<{ check: ProtocolCheck; validationErrors?: Record<string, string> }>();
const emit = defineEmits<{ "update:check": [value: ProtocolCheck] }>();

const { t } = useI18nTyped();

const cfg = computed<TlsCheckConfig>(() => props.check.tls!);

function update(patch: Partial<TlsCheckConfig>) {
  emit("update:check", { ...props.check, tls: { ...cfg.value, ...patch } });
}

const port = computed({
  get: () => cfg.value.port,
  set: (v: number | string) => update({ port: v === "" ? 443 : Number(v) }),
});
const timeoutMs = computed({
  get: () => cfg.value.timeout_ms,
  set: (v: number) => update({ timeout_ms: Number(v) || 0 }),
});
const minDays = computed({
  get: () => cfg.value.min_days_until_expiry,
  set: (v: number) => update({ min_days_until_expiry: Number(v) || 0 }),
});
const verifyChain = computed({
  get: () => cfg.value.verify_chain,
  set: (v: boolean) => update({ verify_chain: v }),
});
const verifyHostname = computed({
  get: () => cfg.value.verify_hostname,
  set: (v: boolean) => update({ verify_hostname: v }),
});
</script>

<template>
  <div class="rounded-default border-border-default mb-4 border">
    <div class="border-border-default flex items-center border-b px-3 py-2.5">
      <div class="rounded-default bg-accent me-2 h-4 w-[0.1875rem] shrink-0" />
      <h3 class="text-text-heading text-base font-semibold">
        {{ t("synthetics.protocolConfig.tls.title") }}
      </h3>
    </div>
    <div class="flex flex-col gap-4 px-3 py-2">
      <div class="flex items-start gap-2">
        <OInput
          v-model.number="port"
          type="number"
          :label="t('synthetics.protocolConfig.port')"
          width="xs"
          :error="!!validationErrors?.['tls.port']"
          :error-message="raw(validationErrors?.['tls.port'])"
          data-test="synthetics-check-tls-port-input"
        />
        <OInput
          v-model.number="timeoutMs"
          type="number"
          :label="t('synthetics.protocolConfig.timeoutMs')"
          width="sm"
          :error="!!validationErrors?.['tls.timeout_ms']"
          :error-message="raw(validationErrors?.['tls.timeout_ms'])"
          data-test="synthetics-check-tls-timeout-input"
        />
      </div>
      <OInput
        v-model.number="minDays"
        type="number"
        :label="t('synthetics.protocolConfig.tls.minDays')"
        width="md"
        data-test="synthetics-check-tls-min-days-input"
      />
      <OSwitch
        v-model="verifyChain"
        :label="t('synthetics.protocolConfig.tls.verifyChain')"
        data-test="synthetics-check-tls-verify-chain-switch"
      />
      <OSwitch
        v-model="verifyHostname"
        :label="t('synthetics.protocolConfig.tls.verifyHostname')"
        data-test="synthetics-check-tls-verify-hostname-switch"
      />
    </div>
  </div>
</template>
