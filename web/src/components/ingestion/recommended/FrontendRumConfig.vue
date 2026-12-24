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

<!--
  FrontendRumConfig — the Data Sources > RUM setup page.

  Hosts one card per platform, chosen with the Browser / React Native switch:
  setupCard/content/rum (browser: NPM / CDN) and
  setupCard/content/rumReactNative (React Native: npm / Yarn + session replay).
  They are separate cards rather than variants of one because the runtime,
  troubleshooting and endpoint shape all differ.

  Both authenticate with the org's RUM token — generated from this page's header
  (see Ingestion.vue) — so the card only appears once that token exists.
-->
<script setup lang="ts">
import { computed, ref } from "vue";
import { useStore } from "vuex";
import { useRoute, useRouter } from "vue-router";
import { watchPaletteOption } from "@/utils/paletteIntent";
import { useI18nTyped } from "@/types/i18n";
import { getIngestionURL, maskText } from "@/utils/zincutils";
import SetupCardRenderer from "@/components/ingestion/setupCard/SetupCardRenderer.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import BetaBadge from "@/components/common/BetaBadge.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import type { CardSubstitutions, RichCardContent } from "@/components/ingestion/setupCard/types";
import rumCard from "@/components/ingestion/setupCard/content/rum";
import rumReactNativeCard from "@/components/ingestion/setupCard/content/rumReactNative";
import rumAndroidCard from "@/components/ingestion/setupCard/content/rumAndroid";
import rumIOSCard from "@/components/ingestion/setupCard/content/rumIOS";
import type { I18nKey } from "@/types/i18n";

defineProps<{
  currOrgIdentifier?: string;
  currUserEmail?: string;
}>();

const store = useStore();
const { t } = useI18nTyped();

const rumToken = computed<string>(() => store.state.organizationData?.rumToken?.rum_token ?? "");
const rumTokenForbidden = computed(() => !!store.state.organizationData?.rumTokenForbidden);

// Full origin (preconnect/CSP hints) and the protocol-less `site` SDK option.
const endpoint = computed(() => (getIngestionURL() as string).replace(/\/$/, ""));
const site = computed(() => endpoint.value.replace(/^https?:\/\//, ""));
const insecureHTTP = computed(() => !String(store.state.API_ENDPOINT ?? "").startsWith("https://"));

const org = computed(() => store.state.selectedOrganization?.identifier ?? "");

/**
 * One entry per SDK we ship a guide for. Adding iOS / Android / Flutter later is
 * a new entry here plus its card builder — the template never changes.
 * `label` is an i18n key; `build` returns that platform's whole card.
 */
const PLATFORMS: {
  id: string;
  labelKey: I18nKey;
  icon: IconName;
  /** Mobile SDKs are still in beta — the switch tags them so it shows up wherever the guide is picked. */
  beta?: boolean;
  build: () => RichCardContent;
}[] = [
  {
    id: "browser",
    labelKey: "ingestion.rumPlatformBrowser",
    icon: "web",
    build: () =>
      rumCard(
        {
          site: site.value,
          endpoint: endpoint.value,
          org: org.value,
          rumToken: rumToken.value,
          rumTokenMasked: maskText(rumToken.value),
          insecureHTTP: insecureHTTP.value,
        },
        t,
      ),
  },
  {
    id: "react-native",
    labelKey: "ingestion.rumPlatformReactNative",
    icon: "smartphone",
    beta: true,
    build: () =>
      rumReactNativeCard(
        {
          endpoint: endpoint.value,
          org: org.value,
          rumToken: rumToken.value,
          rumTokenMasked: maskText(rumToken.value),
          insecureHTTP: insecureHTTP.value,
        },
        t,
      ),
  },
  {
    id: "android",
    labelKey: "ingestion.rumPlatformAndroid",
    icon: "android",
    beta: true,
    build: () =>
      rumAndroidCard({
        endpoint: endpoint.value,
        org: org.value,
        rumToken: rumToken.value,
        rumTokenMasked: maskText(rumToken.value),
        insecureHTTP: insecureHTTP.value,
      }),
  },
  {
    id: "ios",
    labelKey: "ingestion.rumPlatformIOS",
    icon: "phone-iphone",
    beta: true,
    build: () =>
      rumIOSCard({
        endpoint: endpoint.value,
        org: org.value,
        rumToken: rumToken.value,
        rumTokenMasked: maskText(rumToken.value),
        insecureHTTP: insecureHTTP.value,
      }),
  },
];

// A link may name the platform: onboarding's React Native, Android and iOS rows do.
const route = useRoute();
const router = useRouter();
const linked = String(route?.query.platform ?? "");
/** Which platform's setup guide is shown. */
const platform = ref<string>(PLATFORMS.some((p) => p.id === linked) ? linked : PLATFORMS[0].id);
// Command K can pick a platform while this page is already open.
watchPaletteOption(
  router,
  () => route?.query ?? {},
  "platform",
  (id) => {
    if (PLATFORMS.some((p) => p.id === id)) platform.value = String(id);
  },
  { immediate: true, routeName: () => route?.name },
);

const content = computed<RichCardContent>(() =>
  (PLATFORMS.find((p) => p.id === platform.value) ?? PLATFORMS[0]).build(),
);

// The renderer's subs drive detection (org) — RUM never exposes the Basic-auth
// ingestion token, so `token` stays empty (no .env download on this card).
const subs = computed<CardSubstitutions>(() => ({
  url: endpoint.value,
  org: org.value,
  token: "",
}));
</script>

<template>
  <div class="p-2">
    <SetupCardRenderer
      v-if="rumToken"
      :key="platform"
      :content="content"
      :subs="subs"
      data-test="rum-web-setup-card"
    >
      <!-- Platform switch sits on its own row directly under the card title,
           ahead of the tagline and meta chips it selects the guide for. -->
      <template #hero-under-title>
        <OToggleGroup
          :model-value="platform"
          type="single"
          :aria-label="t('ingestion.rumPlatform')"
          data-test="rum-setup-platform-group"
          @update:model-value="(v: any) => v && (platform = v as string)"
        >
          <OToggleGroupItem
            v-for="p in PLATFORMS"
            :key="p.id"
            :value="p.id"
            size="sm"
            :data-test="`rum-setup-platform-${p.id}`"
          >
            <OIcon :name="p.icon" size="xs" class="me-1" />
            {{ t(p.labelKey) }}
            <BetaBadge v-if="p.beta" size="xs" class="ms-1.5" />
          </OToggleGroupItem>
        </OToggleGroup>
      </template>
    </SetupCardRenderer>
    <OBanner
      v-else-if="rumTokenForbidden"
      variant="warning"
      data-test="rum-web-token-forbidden"
      :content="t('ingestion.rumTokenForbiddenMessage')"
    />
    <p v-else class="mt-1" data-test="rum-web-no-token-message">
      {{ t("ingestion.generateRUMTokenMessage") }}
    </p>
  </div>
</template>
