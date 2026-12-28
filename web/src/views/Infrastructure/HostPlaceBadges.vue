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
import { computed, type Component } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import AwsLogo from "~icons/logos/aws";
import GoogleCloudLogo from "~icons/logos/google-cloud";
import KubernetesLogo from "~icons/logos/kubernetes";
import AzureLogo from "~icons/logos/microsoft-azure";
import OTag from "@/lib/core/Badge/OTag.vue";
import { cloudName } from "./hostsFormat";

const props = defineProps<{
  cloud: string | null;
  kubernetes: boolean;
  size: "xs" | "sm";
  cloudDataTest: string;
  kubernetesDataTest: string;
}>();

interface Badge {
  dataTest: string;
  label: I18nText;
  logo?: Component;
}

const { t } = useI18nTyped();

const CLOUD_LOGOS = new Map<string, Component>([
  ["aws", AwsLogo],
  ["gcp", GoogleCloudLogo],
  ["azure", AzureLogo],
]);

const badges = computed<Badge[]>(() => [
  ...(props.cloud
    ? [
        {
          dataTest: props.cloudDataTest,
          label: cloudName(props.cloud),
          logo: CLOUD_LOGOS.get(props.cloud),
        },
      ]
    : []),
  ...(props.kubernetes
    ? [
        {
          dataTest: props.kubernetesDataTest,
          label: t("infra.hosts.kubernetesNode", { product: raw("Kubernetes") }),
          logo: KubernetesLogo,
        },
      ]
    : []),
]);
</script>

<template>
  <OTag
    v-for="badge in badges"
    :key="badge.dataTest"
    variant="default-outline"
    :size="size"
    class="shrink-0"
    :data-test="badge.dataTest"
  >
    <template v-if="badge.logo" #icon>
      <!-- Logos keep their own colours, so dark ones need the light plate of the dark theme. -->
      <span class="bg-glyph-plate rounded-default inline-flex p-px" aria-hidden="true">
        <component :is="badge.logo" class="size-2.5" />
      </span>
    </template>
    {{ badge.label }}
  </OTag>
</template>
