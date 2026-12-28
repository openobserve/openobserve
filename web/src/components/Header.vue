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
  <div class="bg-surface-chrome-deeper flex h-10 w-full shrink-0 flex-nowrap items-center">
    <!-- LEFT SIDE: Logo -->
    <div
      class="flex shrink-0 items-center justify-start gap-1 ps-3 max-xl:min-w-0 max-xl:shrink max-md:ps-1.5 md:max-xl:max-w-[45%] md:max-xl:shrink-0 xl:flex-1 xl:basis-0"
    >
      <OButton
        v-if="!focusMode"
        variant="ghost"
        size="icon-toolbar"
        class="md:hidden"
        data-test="header-mobile-nav-toggle"
        :aria-label="t('components.navbar.mainNavigation')"
        @click="$emit('toggle-mobile-nav')"
      >
        <OIcon name="menu" size="sm" class="size-5!" />
      </OButton>
      <!-- LOGO SECTION: Displays custom or default OpenObserve logo -->
      <!-- Shows custom logo/text if configured in enterprise mode -->
      <div
        class="relative-position flex"
        v-if="
          (config.isEnterprise == 'true' &&
            store.state.zoConfig.hasOwnProperty('custom_logo_text') &&
            store.state.zoConfig.custom_logo_text != '') ||
          (config.isEnterprise == 'true' &&
            store.state.zoConfig.hasOwnProperty('custom_logo_img') &&
            store.state.zoConfig.custom_logo_img != null) ||
          (config.isEnterprise == 'true' &&
            store.state.zoConfig.hasOwnProperty('custom_logo_dark_img') &&
            store.state.zoConfig.custom_logo_dark_img != null)
        "
      >
        <!-- Custom logo text -->
        <a
          v-if="
            store.state.zoConfig.hasOwnProperty('custom_logo_text') &&
            store.state.zoConfig?.custom_logo_text != ''
          "
          :href="homeUrl"
          @click.prevent="goToHome"
          class="me-2 flex min-w-0 cursor-pointer items-center p-0 text-xl font-semibold text-inherit no-underline"
          ><OTruncatedText class="max-w-37.5 max-xl:max-w-24">{{
            store.state.zoConfig.custom_logo_text
          }}</OTruncatedText></a
        >

        <!-- Custom logo image - shows appropriate logo based on current theme -->
        <a :href="homeUrl" @click.prevent="goToHome" class="inline-flex items-center">
          <!-- Dark mode: Show dark logo, fallback to light logo -->
          <img
            :alt="t('common.customLogoAlt')"
            v-if="
              isDark &&
              store.state.zoConfig.hasOwnProperty('custom_logo_dark_img') &&
              store.state.zoConfig?.custom_logo_dark_img != null
            "
            :src="`data:image; base64, ` + store.state.zoConfig?.custom_logo_dark_img"
            class="max-h-8 max-w-37.5 object-contain max-xl:max-w-24 max-md:max-h-6"
          />
          <!-- Light mode: Show light logo, fallback to dark logo -->
          <img
            :alt="t('common.customLogoAlt')"
            v-else-if="
              !isDark &&
              store.state.zoConfig.hasOwnProperty('custom_logo_img') &&
              store.state.zoConfig?.custom_logo_img != null
            "
            :src="`data:image; base64, ` + store.state.zoConfig?.custom_logo_img"
            class="max-h-8 max-w-37.5 object-contain max-xl:max-w-24 max-md:max-h-6"
          />
          <!-- Fallback: Show whichever logo exists (dark or light) -->
          <img
            :alt="t('common.customLogoAlt')"
            v-else-if="
              store.state.zoConfig.hasOwnProperty('custom_logo_dark_img') &&
              store.state.zoConfig?.custom_logo_dark_img != null
            "
            :src="`data:image; base64, ` + store.state.zoConfig?.custom_logo_dark_img"
            class="max-h-8 max-w-37.5 object-contain max-xl:max-w-24 max-md:max-h-6"
          />
          <img
            :alt="t('common.customLogoAlt')"
            v-else-if="
              store.state.zoConfig.hasOwnProperty('custom_logo_img') &&
              store.state.zoConfig?.custom_logo_img != null
            "
            :src="`data:image; base64, ` + store.state.zoConfig?.custom_logo_img"
            class="max-h-8 max-w-37.5 object-contain max-xl:max-w-24 max-md:max-h-6"
          />
        </a>

        <!-- OpenObserve logo (shown alongside custom logo if configured) -->
        <div
          v-if="store.state.zoConfig.custom_hide_self_logo == false"
          class="relative inline-flex min-h-10 items-center"
        >
          <a :href="homeUrl" @click.prevent="goToHome" class="inline-flex items-center">
            <img
              data-test="header-openobserve-logo"
              class="openobserve-logo block h-8 max-w-37.5 cursor-pointer transition-opacity duration-200 hover:opacity-80 max-md:h-6"
              :src="logoSrc"
              :alt="raw('OpenObserve')"
            />
          </a>
        </div>
      </div>

      <!-- Default OpenObserve logo (when no custom logo) -->
      <div v-else class="relative-position relative inline-flex min-h-10 items-center">
        <a :href="homeUrl" @click.prevent="goToHome" class="inline-flex items-center">
          <img
            data-test="header-openobserve-logo"
            class="openobserve-logo block h-8 max-w-37.5 cursor-pointer transition-opacity duration-200 hover:opacity-80 max-md:h-6"
            :src="logoSrc"
            :alt="raw('OpenObserve')"
          />
        </a>
      </div>
      <div
        v-if="securityAccess.canOpen.value"
        class="ms-2 flex shrink-0 items-center max-xl:min-w-0 max-xl:shrink max-md:ms-0 max-md:min-w-12"
      >
        <SolutionSwitcher :security-locked="securityAccess.licenseLocked.value" />
      </div>
    </div>
    <!-- end left side -->

    <!-- A crowded header (wide custom logo, solution switcher) sheds the label, then the keycap, never the button. -->
    <div
      class="@container/search flex min-w-14 flex-1 justify-center px-3 max-md:min-w-9 max-md:px-0 xl:w-66 xl:flex-initial"
    >
      <OButton
        variant="field"
        size="xs"
        class="w-full max-w-60 justify-start ps-1.5! pe-0.75! max-md:w-auto max-md:px-2! @max-[10rem]/search:w-auto md:@max-[6rem]/search:px-3!"
        data-test="header-command-palette"
        @click="$emit('open-command-palette')"
      >
        <OIcon name="search" size="sm" />
        <!-- Where there is no room for it, the text stays as the button's name. -->
        <OTruncatedText
          class="text-text-secondary min-w-0 flex-1 text-start max-md:sr-only @max-[10rem]/search:sr-only"
          >{{ t("commandPalette.trigger") }}</OTruncatedText
        >
        <OShortcut id="commandPalette" class="max-md:hidden @max-[6rem]/search:hidden" />
      </OButton>
    </div>

    <!-- RIGHT SIDE: Controls -->
    <!-- In a root session this side keeps its narrow-screen sizing, so the strip shrinks before an icon is pushed off. -->
    <div
      class="flex items-center justify-end gap-1 pe-3 max-md:pe-1.5"
      :class="
        inSupportSession
          ? 'min-w-0 shrink'
          : 'shrink-0 max-xl:min-w-0 max-xl:shrink md:max-xl:shrink-12 xl:flex-1 xl:basis-0'
      "
    >
      <!-- A root session puts its strip in the slot of Starter packs and the edition badge. -->
      <SupportSessionStrip v-if="inSupportSession" class="me-2" @end="signout" />
      <!-- keyed by org: the chip reads one org's browser copy -->
      <StarterPackCatalogGate
        v-else-if="packsWanted"
        :org="store.state.selectedOrganization.identifier"
      >
        <StarterPackHeaderChip
          :key="store.state.selectedOrganization.identifier"
          class="me-1 max-md:me-0"
        />
      </StarterPackCatalogGate>
      <!-- SAMPLE DATA: stays visible while the org holds sample data -->
      <SampleDataHeaderChip class="me-2" />

      <!-- QUOTA WARNING SECTION: Shows warning when quota threshold is reached -->
      <div
        class="me-4 flex items-center gap-1 max-md:hidden"
        v-if="store.state.organizationData.quotaThresholdMsg"
      >
        <div type="warning" icon="cloud" class="bg-status-warning-bg rounded-default inline p-1.25">
          <OIcon name="warning" size="xs" class="text-warning" />{{
            store.state.organizationData.quotaThresholdMsg
          }}
        </div>
        <OButton
          variant="secondary"
          size="sm"
          class="m-1"
          @click="router.replace('/billings/plans')"
        >
          {{ t("menu.upgradeToProPlan") }}
        </OButton>
      </div>

      <!-- HEADER MENU: Contains all header navigation and user controls -->
      <div class="header-menu flex items-center gap-x-2 max-xl:min-w-0 max-md:gap-x-1">
        <!-- INGESTION QUOTA WARNING: Shows when 85%+ of ingestion limit is used -->
        <OButton
          v-if="config.isEnterprise == 'true' && store.state.zoConfig.ingestion_quota_used >= 85"
          variant="ghost"
          size="icon-toolbar"
          data-test="ingestion-quota-warning-icon"
        >
          <OIcon
            name="warning"
            size="sm"
            class="opacity-60"
            :style="{ color: ingestionQuotaColor }"
          />
          <OTooltip
            side="top"
            align="center"
            :content="t('common.warningIngestionQuota', { percent: ingestionQuotaPercentage })"
          />
        </OButton>

        <OPageHeaderStatus fallback />
        <!-- EDITION BADGE / UPGRADE BUTTON -->
        <!-- Enterprise/Cloud: ghost-muted badge (informational, opens about dialog) -->
        <!-- Open Source: primary CTA to drive upgrades -->
        <OButton
          v-if="!inSupportSession"
          :variant="
            config.isEnterprise === 'true' || config.isCloud === 'true'
              ? 'outline-primary'
              : 'primary'
          "
          size="xs"
          class="max-md:hidden md:max-xl:min-w-0"
          data-test="upgrade-to-enterprise-btn"
          @click="openEnterpriseDialog"
        >
          <template #icon-left>
            <OIcon
              :name="
                config.isEnterprise === 'true' || config.isCloud === 'true'
                  ? 'verified'
                  : 'card-giftcard'
              "
              size="sm"
            />
          </template>
          <span
            class="md:max-xl:truncate"
            :class="securityAccess.canOpen.value ? 'md:max-lg:sr-only' : ''"
            >{{ enterpriseButtonText }}</span
          >
          <OTooltip :content="enterpriseButtonText" />
        </OButton>

        <!-- ORGANIZATION SELECTOR: Dropdown to switch between organizations -->
        <OrganizationSelector
          :organizations="organizations"
          :current="userClickedOrg"
          @select="handleOrgSelection"
        />

        <div
          class="header-utility-icons flex items-center gap-x-2 max-md:shrink-0 max-md:gap-x-1 md:max-xl:shrink-0"
        >
          <!-- AI ASSISTANT: leads the utility-icon cluster; a license that lacks it shows the lock. -->
          <!-- A locked assistant explains itself in place; leaving the page would lose the user's work. -->
          <OPopover v-if="aiLicenseLocked" side="bottom" align="end" :aria-label="aiButtonLabel">
            <template #trigger>
              <OButton
                variant="ai-subtle"
                size="icon-toolbar"
                data-test="menu-link-ai-locked"
                :aria-label="aiButtonLabel"
                class="relative"
              >
                <AssistantSpark :size="20" />
                <OLockBadge class="-end-2! -top-1!" />
                <OTooltip side="bottom" align="center" :content="aiButtonLabel" />
              </OButton>
            </template>
            <p class="text-text-body max-w-64 text-sm" data-test="menu-link-ai-locked-popover">
              {{ aiButtonLabel }}
            </p>
          </OPopover>
          <AssistantHeaderButton v-else-if="aiAssistantShown" />

          <!-- THEME SWITCHER: Toggle between light and dark mode -->
          <ThemeSwitcher class="max-md:hidden"></ThemeSwitcher>

          <!-- SLACK COMMUNITY LINK -->
          <OButton
            variant="ghost"
            size="icon-toolbar"
            class="max-md:hidden"
            data-test="menu-link-slack-item"
            :aria-label="raw('Slack')"
            @click="openSlack"
          >
            <component :is="slackIcon" class="size-5 shrink-0" />
            <OTooltip side="top" align="center" :content="raw('Slack')" />
          </OButton>

          <!-- HELP MENU: Contains links to docs, API, and about page -->
          <ODropdown side="bottom" align="end">
            <template #trigger>
              <OButton
                variant="ghost"
                size="icon-toolbar"
                class="max-md:hidden"
                data-test="menu-link-help-item"
                :aria-label="t('menu.help')"
              >
                <OIcon name="help-outline" size="sm" class="size-5!" />
                <OTooltip side="top" align="center" :content="t('menu.help')" />
              </OButton>
            </template>
            <div class="header-menu-bar min-w-62.5">
              <!-- OpenAPI link (only for non-cloud deployments) -->
              <template
                v-if="
                  config.isCloud !== 'true' &&
                  !store.state.zoConfig?.custom_hide_menus?.split(',')?.includes('openapi')
                "
              >
                <ODropdownItem
                  data-test="menu-link-openapi-item"
                  @select="navigateToOpenAPI(zoBackendUrl)"
                >
                  {{ raw("OpenAPI") }}
                </ODropdownItem>
                <ODropdownSeparator />
              </template>

              <!-- Documentation link -->
              <ODropdownItem data-test="menu-link-docs-item" @select="navigateToDocs()">
                {{ t(`menu.docs`) }}
              </ODropdownItem>
              <ODropdownSeparator />

              <!-- Keyboard shortcuts -->
              <ODropdownItem
                data-test="menu-link-shortcuts-item"
                shortcut-id="openCheatsheet"
                @select="openShortcuts"
              >
                {{ t("menu.keyboardShortcuts") }}
              </ODropdownItem>
              <ODropdownSeparator />

              <!-- About page link -->
              <ODropdownItem data-test="menu-link-about-item" @select="goToAbout">
                {{ t(`menu.about`) }}
              </ODropdownItem>
            </div>
          </ODropdown>

          <!-- USER PROFILE MENU: Profile, language, theme, and logout -->
          <ODropdown
            side="bottom"
            align="end"
            @update:open="
              (open) => {
                if (!open) showLanguageSubmenu = false;
              }
            "
          >
            <template #trigger>
              <OButton
                variant="ghost"
                size="icon-toolbar"
                data-test="header-my-account-profile-icon"
                :aria-label="
                  user.given_name ? user.given_name + ' ' + user.family_name : user.email
                "
              >
                <OIcon :name="user.picture ? user.picture : 'person'" size="sm" class="size-5!" />
                <OTooltip
                  side="top"
                  align="center"
                  :content="user.given_name ? user.given_name + ' ' + user.family_name : user.email"
                />
              </OButton>
            </template>
            <div class="header-menu-bar min-w-62.5">
              <!-- User information (non-clickable info row) -->
              <div class="flex items-center gap-3 px-3 py-2">
                <OIcon :name="user.picture ? user.picture : 'person'" size="xs" />
                <span class="truncate text-sm">{{
                  user.given_name ? user.given_name + " " + user.family_name : user.email
                }}</span>
              </div>
              <ODropdownSeparator />

              <!-- A menuitem cannot hold menuitems, so the list is the row's sibling inside one positioned wrapper. -->
              <div class="relative" role="none">
                <ODropdownItem
                  data-test="header-language-submenu-trigger"
                  class="focus-visible:ring-focus-ring-accent focus-visible:ring-2 focus-visible:ring-inset"
                  aria-haspopup="menu"
                  :aria-expanded="showLanguageSubmenu"
                  @select="onLanguageRowSelect"
                  @keydown="onLanguageRowKeydown"
                >
                  <template #icon-left>
                    <OIcon size="xs" name="language" class="padding-none" />
                  </template>
                  <span class="flex-1 whitespace-nowrap">{{ t("menu.language") }}</span>
                  <span class="inline-flex items-center gap-1.5 whitespace-nowrap opacity-75">
                    <img
                      v-if="selectedLanguage.icon && selectedLanguage.icon.startsWith('img:')"
                      :src="selectedLanguage.icon.slice(4)"
                      :alt="selectedLanguage.label"
                      class="rounded-default inline-block h-3 w-4 shrink-0 object-cover"
                    />
                    <OIcon
                      v-else-if="selectedLanguage.icon"
                      size="xs"
                      :name="selectedLanguage.icon"
                      class="padding-none"
                    />
                    <span>{{ selectedLanguage.label }}</span>
                  </span>
                  <OIcon size="xs" name="chevron-right" />
                </ODropdownItem>

                <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- only moves focus between the menu items inside, which are the keyboard targets -->
                <div
                  v-if="showLanguageSubmenu"
                  ref="languageListRef"
                  role="group"
                  :aria-label="t('menu.language')"
                  class="rounded-default bg-dropdown-bg shadow-overlay max-lg:border-dropdown-border absolute end-full top-0 z-9999 me-1 min-w-50 border border-transparent py-1 max-lg:static max-lg:me-0 max-lg:mt-1 max-lg:w-full max-lg:min-w-0 max-lg:shadow-none"
                  data-test="language-dropdown-item"
                  @keydown="onLanguageListKeydown"
                >
                  <ODropdownItem
                    v-for="lang in langList"
                    :key="lang.code"
                    :data-test="`language-dropdown-item-${lang.code}`"
                    :class="{ 'font-semibold': selectedLanguage.code === lang.code }"
                    @select="
                      changeLanguage(lang);
                      showLanguageSubmenu = false;
                    "
                  >
                    <img
                      v-if="lang.icon && lang.icon.startsWith('img:')"
                      :src="lang.icon.slice(4)"
                      :alt="lang.label"
                      class="rounded-default inline-block h-3 w-4 shrink-0 object-cover"
                    />
                    <OIcon v-else-if="lang.icon" size="xs" :name="lang.icon" />
                    <span class="flex-1">{{ lang.label }}</span>
                    <OIcon v-if="selectedLanguage.code === lang.code" size="xs" name="check" />
                  </ODropdownItem>
                </div>
              </div>
              <ODropdownSeparator />

              <!-- Theme management -->
              <ODropdownItem
                data-test="menu-link-predefined-themes-item"
                @select="openPredefinedThemes"
              >
                <template #icon-left>
                  <OIcon size="xs" name="color-lens" class="padding-none" />
                </template>
                {{ t("common.manageTheme") }}
              </ODropdownItem>
              <ODropdownSeparator />

              <template v-if="linkedAccountsVisible">
                <ODropdownItem
                  data-test="menu-link-linked-accounts-item"
                  @select="showLinkedAccounts = true"
                >
                  <template #icon-left>
                    <OIcon size="xs" name="link" class="padding-none" />
                  </template>
                  {{ t("menu.linkedAccounts") }}
                </ODropdownItem>
              </template>
              <ODropdownItem
                v-if="connectedAppsVisible"
                data-test="menu-link-connected-apps-item"
                @select="openConnectedApps"
              >
                <template #icon-left>
                  <OIcon size="xs" name="apps" class="padding-none" />
                </template>
                {{ t("mcpOAuth.myApps.menuItem") }}
              </ODropdownItem>
              <ODropdownSeparator v-if="linkedAccountsVisible || connectedAppsVisible" />

              <!-- Logout -->
              <ODropdownItem
                data-test="menu-link-logout-item"
                variant="destructive"
                @select="signout"
              >
                <template #icon-left>
                  <OIcon size="xs" name="exit-to-app" class="padding-none" />
                </template>
                {{ t("menu.signOut") }}
              </ODropdownItem>
            </div>
          </ODropdown>
        </div>
      </div>
    </div>
    <!-- end right side -->

    <!-- Enterprise Upgrade Dialog -->
    <EnterpriseUpgradeDialog v-model="showEnterpriseDialog" />
    <LinkedAccountsDialog v-if="linkedAccountsVisible" v-model:open="showLinkedAccounts" />
  </div>
</template>

<script lang="ts">
import {
  defineAsyncComponent,
  defineComponent,
  PropType,
  computed,
  effectScope,
  nextTick,
  onMounted,
  ref,
  watch,
} from "vue";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { raw, useI18nTyped } from "@/types/i18n";
import { useTheme } from "@/composables/useTheme";
import { useEnterpriseUpgradeDialog } from "@/composables/useEnterpriseUpgradeDialog";
import useBreakpoint from "@/composables/useBreakpoint";
import ThemeSwitcher from "./ThemeSwitcher.vue";
import EnterpriseUpgradeDialog from "./EnterpriseUpgradeDialog.vue";
import OrganizationSelector from "./OrganizationSelector.vue";
import SolutionSwitcher from "./SolutionSwitcher.vue";
import { useSecurityAccess } from "@/composables/security/useSecurityAccess";
import LinkedAccountsDialog from "./settings/LinkedAccountsDialog.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OShortcut from "@/lib/core/Shortcut/OShortcut.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OPageHeaderStatus from "@/lib/core/PageHeader/OPageHeaderStatus.vue";
import AssistantSpark from "@/components/ai-assistant/common/AssistantSpark.vue";
import OLockBadge from "@/lib/core/Badge/OLockBadge.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { checkFeatureAccess } from "@/utils/enterpriseFeatures";
import { readSlackOrgConfig } from "@/utils/slackSettings";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import SampleDataHeaderChip from "@/components/sampleData/SampleDataHeaderChip.vue";
import StarterPackCatalogGate from "@/components/starterPacks/StarterPackCatalogGate.vue";
import SupportSessionStrip from "@/components/supportSession/SupportSessionStrip.vue";
import { sessionBanner } from "@/utils/supportSession";
import { STARTER_PACKS_ENABLED } from "@/constants/starterPacks";
import { hasSavedMatches } from "@/composables/starterPacks/useBrowserMatches";
import { packCatalogOrg, packCatalogState } from "@/composables/starterPacks/usePackCatalog";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";

import { getImageURL } from "@/utils/zincutils";
import { menuState } from "@/utils/featureGate";
import { useFeatureNames, useLockedLabel } from "@/composables/useFeatureLock";
import { chartColor } from "@/utils/chartTheme";
import { toast } from "@/lib/feedback/Toast/useToast";

// Async: the chip shows only once the pack catalog arrives, so the header chunk does not carry its setup code.
const loadStarterPackChip = () => import("@/components/starterPacks/StarterPackHeaderChip.vue");
// The chip draws the starter-pack popup, so when its code fails to load, a button that opens the popup says so.
const StarterPackChipFailed = defineComponent({
  setup() {
    const { t } = useI18nTyped();
    const org = useStore().state.selectedOrganization.identifier;
    // Stops with this component.
    const scope = effectScope();
    void import("@/composables/starterPacks/useStarterPackPopup")
      .then(({ useStarterPackPopup }) => {
        if (!scope.active) return;
        scope.run(() => {
          const popup = useStarterPackPopup(org);
          watch(
            popup.open,
            (open) => {
              if (!open) return;
              popup.close();
              toast({ variant: "error", message: t("emptyState.loadError.reloadPage") });
            },
            { immediate: true },
          );
        });
      })
      .catch(() => {});
    return () => null;
  },
});
const StarterPackHeaderChip = defineAsyncComponent({
  loader: loadStarterPackChip,
  errorComponent: StarterPackChipFailed,
});

export default defineComponent({
  name: "HeaderComponent",
  components: {
    OPopover,
    // Async, so the header's chunk does not carry the assistant.
    AssistantHeaderButton: defineAsyncComponent(
      () => import("@/components/ai-assistant/shell/AssistantHeaderButton.vue"),
    ),
    OPageHeaderStatus,
    ThemeSwitcher,
    EnterpriseUpgradeDialog,
    OrganizationSelector,
    SolutionSwitcher,
    SampleDataHeaderChip,
    StarterPackCatalogGate,
    StarterPackHeaderChip,
    SupportSessionStrip,
    LinkedAccountsDialog,
    OButton,
    OShortcut,
    OTruncatedText,
    OIcon,
    AssistantSpark,
    OLockBadge,
    OTooltip,
    ODropdown,
    ODropdownItem,
    ODropdownSeparator,
  },
  props: {
    // Store instance
    store: {
      type: Object as PropType<any>,
      required: true,
    },
    // Router instance
    router: {
      type: Object as PropType<any>,
      required: true,
    },
    // Configuration object
    config: {
      type: Object as PropType<any>,
      required: true,
    },
    // Current user information
    user: {
      type: Object as PropType<any>,
      required: true,
    },
    // Slack icon component
    slackIcon: {
      type: Object as PropType<any>,
      required: true,
    },
    // Backend URL
    zoBackendUrl: {
      type: String,
      required: true,
    },
    // List of available languages
    langList: {
      type: Array as PropType<any[]>,
      required: true,
    },
    // Currently selected language
    selectedLanguage: {
      type: Object as PropType<any>,
      required: true,
    },
    // Selected organization
    selectedOrg: {
      type: Object as PropType<any>,
      required: true,
    },
    // User clicked organization (for UI sync)
    userClickedOrg: {
      type: Object as PropType<any>,
      required: true,
    },
    // Full list of organizations for the selector
    organizations: {
      type: Array as PropType<any[]>,
      required: true,
    },
  },
  emits: [
    "update:selectedOrg",
    "updateOrganization",
    "goToHome",
    "goToAbout",
    "openSlack",
    "navigateToOpenAPI",
    "navigateToDocs",
    "changeLanguage",
    "openPredefinedThemes",
    "openShortcuts",
    "open-command-palette",
    "toggle-mobile-nav",
    "signout",
  ],
  setup(props, { emit }) {
    // Home imports the same pack code even when the chip is off, so fetch it once the first screen is idle and a Home click does not wait.
    onMounted(() => {
      if (navigator.connection?.saveData) return;
      const warm = () => void loadStarterPackChip().catch(() => {});
      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(warm, { timeout: 3000 });
      } else {
        setTimeout(warm, 1500);
      }
    });
    const securityAccess = useSecurityAccess();
    const { t } = useI18nTyped();
    const { featureName } = useFeatureNames();
    const lockedLabel = useLockedLabel();
    const router = useRouter();
    const { isDark } = useTheme();

    const homeUrl = computed(() => {
      if (!router) return "/";
      return router.resolve({
        path: "/",
        query: {
          org_identifier: props.store.state.selectedOrganization?.identifier,
        },
      }).href;
    });

    // Enterprise upgrade dialog state — a module-level singleton (see the
    // composable) so a locked feature's tooltip link elsewhere in the app can
    // open the SAME dialog instance this header button does.
    const { isOpen: showEnterpriseDialog, open: openEnterpriseDialog } =
      useEnterpriseUpgradeDialog();

    const showLanguageSubmenu = ref(false);
    const languageListRef = ref<HTMLElement | null>(null);
    const { lgUp, isMobile } = useBreakpoint();
    const logoSrc = computed(() =>
      getImageURL(
        isMobile.value
          ? isDark.value
            ? "openobserve_favicon_dark.ico"
            : "images/common/openobserve_favicon.png"
          : isDark.value
            ? "images/common/openobserve_latest_dark_2.svg"
            : "images/common/openobserve_latest_light_2.svg",
      ),
    );

    const languageItems = (): HTMLElement[] =>
      Array.from(
        languageListRef.value?.querySelectorAll<HTMLElement>(
          '[data-test^="language-dropdown-item-"]',
        ) ?? [],
      );

    const focusSelectedLanguage = async () => {
      await nextTick();
      const items = languageItems();
      const selected = items.find(
        (el) => el.dataset.test === `language-dropdown-item-${props.selectedLanguage.code}`,
      );
      (selected ?? items[0])?.focus();
    };

    const focusLanguageRow = () => {
      const row = languageListRef.value?.parentElement?.querySelector<HTMLElement>(
        '[data-test="header-language-submenu-trigger"]',
      );
      row?.focus();
    };

    const closeLanguageList = () => {
      focusLanguageRow();
      showLanguageSubmenu.value = false;
    };

    // preventDefault keeps the profile menu open; reka closes it on any unprevented select.
    const onLanguageRowSelect = (event: Event) => {
      event.preventDefault();
      showLanguageSubmenu.value = !showLanguageSubmenu.value;
      if (showLanguageSubmenu.value) focusSelectedLanguage();
    };

    // Either horizontal arrow opens: the chevron points inline-end while the list opens inline-start.
    const onLanguageRowKeydown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      event.stopPropagation();
      showLanguageSubmenu.value = true;
      focusSelectedLanguage();
    };

    const onLanguageListKeydown = (event: KeyboardEvent) => {
      const items = languageItems();
      const index = items.indexOf(document.activeElement as HTMLElement);
      const awayKey = document.documentElement.dir === "rtl" ? "ArrowLeft" : "ArrowRight";
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const step = event.key === "ArrowDown" ? 1 : -1;
        items[(index + step + items.length) % items.length]?.focus();
      } else if (event.key === "Escape") {
        closeLanguageList();
      } else if (event.key === awayKey) {
        // Below lg the list sits inline under its row, so there is nothing to the side to return to.
        if (!lgUp.value) return;
        closeLanguageList();
      } else {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    };

    // NOT `buildFeatureGateContext()` — that reads the `@/aws-exports`
    // singleton directly, but this component takes edition info as its own
    // `config` PROP (so a host can inject it / tests can override it) rather
    // than importing the module. Build the context from the prop instead.
    const aiAccess = computed(() =>
      checkFeatureAccess("aiAssistant", {
        isEnterprise: props.config.isEnterprise === "true",
        isCloud: props.config.isCloud === "true",
        rbac: props.store.state.zoConfig?.rbac_enabled !== false,
      }),
    );
    // A focus-mode route has no side menu and no AI panel, so their buttons go too.
    const focusMode = computed(() => props.router?.currentRoute?.value?.meta?.focusMode === true);
    // The license map applies once the edition allows the assistant.
    const aiAssistantState = computed(() =>
      menuState(
        props.store.state.zoConfig?.features,
        "ai_assistant",
        Boolean(props.store.state.zoConfig.ai_enabled),
      ),
    );
    const aiButtonLabel = computed(() =>
      lockedLabel(["ai_assistant"], featureName("ai_assistant") ?? t("featureLock.thisFeature")),
    );
    const aiLicenseLocked = computed(
      () => !focusMode.value && aiAccess.value.allowed && aiAssistantState.value === "locked",
    );
    // With AI off the assistant's own gate shows admins its setup card, so only a menu hidden while AI is on hides it.
    const aiAssistantShown = computed(
      () =>
        !focusMode.value &&
        aiAccess.value.visible &&
        !(aiAssistantState.value === "hidden" && props.store.state.zoConfig?.ai_enabled === true),
    );

    // The edition gate and the org's runtime switch both have to pass, as for Settings › Slack.
    const linkedAccountsVisible = computed(
      () =>
        checkFeatureAccess("slack", {
          isEnterprise: props.config.isEnterprise === "true",
          isCloud: props.config.isCloud === "true",
          rbac: props.store.state.zoConfig?.rbac_enabled !== false,
        }).allowed && readSlackOrgConfig(props.store.state.zoConfig).enabled,
    );
    const showLinkedAccounts = ref(false);
    // The builds that register the /connected-apps route, so the menu never links to a missing page.
    const connectedAppsVisible = computed(
      () => props.config.isEnterprise === "true" || props.config.isCloud === "true",
    );
    const openConnectedApps = () => {
      router.push({
        name: "connectedApps",
        query: { org_identifier: props.store.state.selectedOrganization?.identifier },
      });
    };

    // Computed property for enterprise button text based on deployment type
    const enterpriseButtonText = computed(() => {
      const isEnterprise = props.config.isEnterprise === "true";
      const isCloud = props.config.isCloud === "true";

      if (isCloud) {
        return t("about.header_button.cloud_features", { product: raw("OpenObserve") });
      } else if (isEnterprise) {
        return t("about.header_button.enterprise_edition");
      } else {
        return t("about.header_button.get_enterprise_free");
      }
    });

    // Computed property for ingestion quota percentage
    const ingestionQuotaPercentage = computed(() => {
      return Math.ceil(props.store.state.zoConfig.ingestion_quota_used * 100) / 100 || 0;
    });

    // Computed property for ingestion quota warning color
    const ingestionQuotaColor = computed(() => {
      return props.store.state.zoConfig.ingestion_quota_used >= 95
        ? chartColor("--color-status-negative")
        : chartColor("--color-status-warning-text");
    });

    // The header is on every page, so it asks for no catalog until this browser has something to show.
    const packsWanted = computed(() => {
      const org = props.store.state.selectedOrganization?.identifier;
      if (!STARTER_PACKS_ENABLED || !org) return false;
      const askedElsewhere = packCatalogOrg.value === org && packCatalogState.value !== "error";
      return askedElsewhere || hasSavedMatches(org);
    });

    const inSupportSession = computed(() => !!sessionBanner(props.store.state.zoConfig));

    // Event handlers that emit to parent component
    const updateOrganization = () => {
      emit("updateOrganization");
    };

    const goToHome = () => {
      emit("goToHome");
    };

    const goToAbout = () => {
      emit("goToAbout");
    };

    const openSlack = () => {
      emit("openSlack");
    };

    const navigateToOpenAPI = (url: string) => {
      emit("navigateToOpenAPI", url);
    };

    const navigateToDocs = () => {
      emit("navigateToDocs");
    };

    const changeLanguage = (lang: any) => {
      emit("changeLanguage", lang);
    };

    const openPredefinedThemes = () => {
      emit("openPredefinedThemes");
    };

    const openShortcuts = () => {
      emit("openShortcuts");
    };

    const signout = () => {
      emit("signout");
    };

    // Handle organization selection from the OrganizationSelector menu
    const handleOrgSelection = (org: any) => {
      emit("update:selectedOrg", org);
      emit("updateOrganization");
    };

    return {
      packsWanted,
      inSupportSession,
      securityAccess,
      isDark,
      logoSrc,
      t,
      raw,
      getImageURL,
      enterpriseButtonText,
      ingestionQuotaPercentage,
      ingestionQuotaColor,
      showEnterpriseDialog,
      showLanguageSubmenu,
      languageListRef,
      onLanguageRowSelect,
      onLanguageRowKeydown,
      onLanguageListKeydown,
      updateOrganization,
      goToHome,
      homeUrl,
      goToAbout,
      aiButtonLabel,
      focusMode,
      aiLicenseLocked,
      aiAssistantShown,
      linkedAccountsVisible,
      showLinkedAccounts,
      connectedAppsVisible,
      openConnectedApps,
      openSlack,
      navigateToOpenAPI,
      navigateToDocs,
      changeLanguage,
      openPredefinedThemes,
      openShortcuts,
      signout,
      handleOrgSelection,
      openEnterpriseDialog,
    };
  },
});
</script>

<style scoped>
/* keep(lib-override:o2-button): dark-only, element-scoped re-point of OButton's
   ghost-primary tokens for the navbar upgrade CTA. The custom properties are READ by OButton's
   own internal DOM, so they have to be declared on the button element itself —
   there is no utility that sets them. Scoping appends [data-v] to the
   [data-test] compound, which is OButton's root and therefore carries this
   component's scope id. Was a global in styles/utilities.css (W1.d). */
.dark [data-test="upgrade-to-enterprise-btn"] {
  --color-button-ghost-primary-active-bg: var(--color-primary-900);
  --color-button-ghost-primary-text: var(--color-primary-200);
}
</style>
