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
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import ORadioGroup from "@/lib/forms/Radio/ORadioGroup.vue";
import McpOAuthAppIdentity from "./McpOAuthAppIdentity.vue";
import McpOAuthSwitchAccount from "./McpOAuthSwitchAccount.vue";
import { useI18nTyped } from "@/types/i18n";
import type { McpAccess, McpConsentView } from "@/types/mcpOAuth";
import { fixedAccess, hostedWarningText } from "@/utils/mcpOAuth";

const props = defineProps<{
  view: McpConsentView;
  busy: "allow" | "cancel" | "switch" | null;
}>();

const remote = defineModel<boolean>("remote", { default: false });
const access = defineModel<McpAccess>("access", { default: "read" });
const emit = defineEmits<{ decide: [decision: "allow" | "cancel"]; switchAccount: [] }>();

const { t } = useI18nTyped();

const hosted = computed(() => props.view.redirect.class === "web");
const fixed = computed(() => fixedAccess(t, props.view));
const verified = computed(() => props.view.client.label === "domain_verified");
</script>

<template>
  <div class="flex flex-col gap-4" data-test="mcp-oauth-consent">
    <McpOAuthAppIdentity :client="view.client" />
    <div class="flex flex-col gap-1">
      <i18n-t
        keypath="mcpOAuth.consent.wantsToConnect"
        tag="p"
        scope="global"
        class="text-text-body text-base"
      >
        <template #org>
          <b data-test="mcp-oauth-org">{{ view.org?.name }}</b>
        </template>
      </i18n-t>
      <div class="flex flex-wrap items-center gap-x-2">
        <p class="text-text-secondary text-sm" data-test="mcp-oauth-account">
          {{ t("mcpOAuth.consent.signedInAs", { email: view.account.email }) }}
        </p>
        <McpOAuthSwitchAccount :busy="busy" @switch-account="emit('switchAccount')" />
      </div>
    </div>
    <OBanner
      v-if="view.remote_machine_seen"
      variant="default"
      icon="info"
      dense
      :content="t('mcpOAuth.consent.remoteMachineSeen')"
      data-test="mcp-oauth-remote-seen"
    />
    <dl class="border-border-subtle flex flex-col border-y">
      <div
        class="border-border-subtle grid grid-cols-[7rem_1fr] gap-3 border-b py-3 max-md:grid-cols-1 max-md:gap-1"
      >
        <dt class="text-text-secondary text-sm">{{ t("mcpOAuth.consent.accessLabel") }}</dt>
        <dd class="text-text-body text-sm" data-test="mcp-oauth-access">
          <span v-if="fixed" class="flex flex-col" data-test="mcp-oauth-access-role-read-only">
            {{ fixed.label }}
            <span v-if="fixed.reason" class="text-text-secondary text-xs">{{ fixed.reason }}</span>
          </span>
          <ORadioGroup
            v-else
            v-model="access"
            :label="t('mcpOAuth.consent.accessLabel')"
            data-test="mcp-oauth-access-choice"
          >
            <ORadio value="read" data-test="mcp-oauth-access-read">
              <template #label>
                <span class="flex flex-col">
                  <span class="text-text-body text-sm font-medium">
                    {{ t("mcpOAuth.consent.accessReadLabel") }}
                  </span>
                  <span class="text-text-secondary text-xs font-normal">
                    {{ t("mcpOAuth.consent.accessReadHint") }}
                  </span>
                </span>
              </template>
            </ORadio>
            <ORadio value="role" data-test="mcp-oauth-access-role">
              <template #label>
                <span class="flex flex-col">
                  <span class="text-text-body text-sm font-medium">
                    {{ t("mcpOAuth.consent.accessRoleLabel") }}
                  </span>
                  <span class="text-text-secondary text-xs font-normal">
                    {{ t("mcpOAuth.consent.accessRoleHint", { org: view.org?.name }) }}
                  </span>
                </span>
              </template>
            </ORadio>
          </ORadioGroup>
        </dd>
      </div>
      <div
        class="border-border-subtle grid grid-cols-[7rem_1fr] gap-3 border-b py-3 max-md:grid-cols-1 max-md:gap-1"
      >
        <dt class="text-text-secondary text-sm">{{ t("mcpOAuth.consent.lastsLabel") }}</dt>
        <dd class="text-text-body text-sm">{{ t("mcpOAuth.consent.lasts") }}</dd>
      </div>
      <div class="grid grid-cols-[7rem_1fr] gap-3 py-3 max-md:grid-cols-1 max-md:gap-1">
        <dt class="text-text-secondary text-sm">{{ t("mcpOAuth.consent.returnsToLabel") }}</dt>
        <dd class="flex flex-col gap-3">
          <!-- Both lines share one grid cell, so ticking the box swaps them without moving anything below. -->
          <div class="grid [&>*]:col-start-1 [&>*]:row-start-1">
            <OBanner
              v-if="hosted"
              variant="warning"
              icon="warning"
              dense
              :content="hostedWarningText(t, view)"
              data-test="mcp-oauth-return-line"
            />
            <p
              v-else
              class="text-text-body text-sm"
              :class="{ invisible: remote }"
              data-test="mcp-oauth-return-line"
            >
              {{ t("mcpOAuth.consent.redirectLoopback") }}
            </p>
            <OBanner
              v-if="view.offer_remote_machine"
              variant="warning"
              icon="warning"
              dense
              :class="{ invisible: !remote }"
              :content="t('mcpOAuth.consent.remoteMachineWarning')"
              data-test="mcp-oauth-remote-warning"
            />
          </div>
          <OCheckbox
            v-if="view.offer_remote_machine"
            v-model="remote"
            data-test="mcp-oauth-remote-machine"
          >
            <template #label>
              <span class="flex flex-col">
                <span class="text-text-body text-sm font-medium">
                  {{ t("mcpOAuth.consent.remoteMachine") }}
                </span>
                <span class="text-text-secondary text-xs">
                  {{ t("mcpOAuth.consent.remoteMachineHint") }}
                </span>
              </span>
            </template>
          </OCheckbox>
        </dd>
      </div>
    </dl>
    <p v-if="verified" class="text-text-secondary text-sm" data-test="mcp-oauth-shared-grant">
      {{ t("mcpOAuth.consent.sharedGrant") }}
    </p>
    <div class="grid grid-cols-2 gap-2">
      <OButton
        variant="outline"
        size="sm-action"
        block
        :loading="busy === 'cancel'"
        :disabled="!!busy"
        data-test="mcp-oauth-cancel"
        @click="emit('decide', 'cancel')"
      >
        {{ t("common.cancel") }}
      </OButton>
      <OButton
        variant="primary"
        size="sm-action"
        block
        :loading="busy === 'allow'"
        :disabled="!!busy"
        data-test="mcp-oauth-allow"
        @click="emit('decide', 'allow')"
      >
        {{ t("mcpOAuth.consent.allow") }}
      </OButton>
    </div>
  </div>
</template>
