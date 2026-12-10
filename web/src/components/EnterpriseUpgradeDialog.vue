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
  <ODialog
    v-model:open="showDialog"
    data-test="enterprise-upgrade-dialog"
    :show-close="false"
    :width="75"
    @update:open="(v) => !v && onDialogHide()"
  >
    <div
      class="enterprise-dialog-v3 relative -mx-(--spacing-dialog-content-px) -my-(--spacing-dialog-content-py) flex max-h-[90vh] flex-col overflow-hidden"
    >
      <!-- Close Button -->
      <div class="text-text-secondary hover:text-text-body absolute top-4 right-4 z-100">
        <OButton
          :aria-label="t('common.close')"
          variant="ghost"
          size="icon"
          @click="showDialog = false"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </OButton>
      </div>

      <div
        class="dialog-split-layout flex min-h-0 flex-1 max-[56.25rem]:flex-col"
        :class="{ 'cloud-layout': dialogConfig.isCloudLayout }"
      >
        <!-- Left Panel - Hero Section (hidden for Cloud) -->
        <div
          v-if="!dialogConfig.isCloudLayout"
          class="hero-panel relative flex min-h-0 [flex:0_0_35%] flex-col overflow-y-auto bg-[linear-gradient(135deg,var(--color-theme-accent)_0%,color-mix(in_srgb,var(--color-theme-accent)_85%,black_15%)_100%)] p-10 text-white max-[56.25rem]:min-h-100 max-[56.25rem]:flex-none"
        >
          <div class="m-auto flex w-full max-w-100 flex-1 flex-col items-center justify-center">
            <!-- eslint-disable local/no-hardcoded-px -- optical effect, not layout — scaling it with text makes elevation bloom -->
            <div
              class="rounded-default mb-6 flex h-20 w-20 items-center justify-center bg-[rgba(255,255,255,0.15)] backdrop-blur-[10px]"
            >
              <!-- eslint-enable local/no-hardcoded-px -->
              <OIcon name="workspace-premium" size="xl" />
            </div>

            <div
              data-test="enterprise-upgrade-hero-title"
              class="mb-4 text-center text-3xl leading-[1.2] font-bold text-white"
            >
              {{ dialogConfig.heroTitle }}
            </div>

            <div class="mb-6 text-center text-sm leading-[1.6] text-white opacity-[0.95]">
              {{ dialogConfig.offerText }}
            </div>

            <div class="mb-8 flex flex-row items-center justify-center gap-4">
              <!-- Loading State: Show skeleton -->
              <template v-if="isLoadingLicense && dialogConfig.showUsageIndicator">
                <OSkeleton
                  class="h-10 w-10 shrink-0 rounded-full"
                  data-test="enterprise-upgrade-usage-indicator-skeleton"
                />
                <OSkeleton
                  class="rounded-default shrink-0"
                  style="width: 12.5rem; height: 2.75rem"
                  data-test="enterprise-upgrade-offer-badge-skeleton"
                />
              </template>

              <!-- Loaded State: Show actual data -->
              <template v-else>
                <!-- eslint-disable local/no-hardcoded-px -- optical effect, not layout — scaling shadow and blur with text makes elevation bloom -->
                <div
                  data-test="enterprise-upgrade-offer-badge"
                  class="rounded-default shadow-success-500/40 inline-flex items-center bg-[linear-gradient(135deg,#22c55e_0%,#4ade80_100%)] px-5 py-2.5 text-sm font-bold text-white shadow-lg backdrop-blur-[10px]"
                  :class="{
                    'bg-[rgba(255,255,255,0.2)]! shadow-md!': dialogConfig.isLicensed,
                  }"
                >
                  <!-- eslint-enable local/no-hardcoded-px -->
                  <OIcon
                    v-if="!dialogConfig.showUsageIndicator"
                    :name="dialogConfig.badgeIcon"
                    size="md"
                    class="me-1"
                  />
                  <span>{{ dialogConfig.badgeText }}</span>
                </div>
              </template>
            </div>

            <!-- Usage Chart (only for Enterprise with license) -->
            <!-- eslint-disable local/no-hardcoded-px -- optical effect, not layout — scaling the backdrop blur with text makes elevation bloom -->
            <div
              v-if="dialogConfig.isLicensed"
              class="rounded-default mb-6 w-full border border-[rgba(255,255,255,0.2)] bg-[rgba(255,255,255,0.1)] p-4 backdrop-blur-[10px]"
            >
              <!-- eslint-enable local/no-hardcoded-px -->
              <!-- Loading skeleton -->
              <template v-if="isLoadingLicense">
                <OSkeleton
                  class="chart-skeleton rounded-default"
                  style="height: 9.375rem"
                  data-test="enterprise-upgrade-chart-skeleton"
                />
              </template>
              <!-- Loaded chart -->
              <template v-else-if="chartData">
                <div class="relative w-full">
                  <div
                    class="usage-chart-container mx-auto max-h-37.5 min-h-37.5 w-full overflow-visible p-0"
                    style="height: 9.375rem"
                  >
                    <ChartRenderer :key="dashboardRenderKey" :data="chartData" />
                  </div>
                  <div
                    v-if="isIngestionUnlimited"
                    class="mt-1 text-center text-xs"
                    style="color: rgba(255, 255, 255, 0.7); font-size: var(--text-3xs)"
                  >
                    {{ t("about.usage_shows_zero_unlimited") }}
                  </div>
                </div>
              </template>
            </div>

            <div class="flex w-full flex-col gap-3">
              <!-- eslint-disable local/no-hardcoded-px -- optical effect, not layout — shadow offsets/blurs and the 1px active-press nudge must not scale with text -->
              <OButton
                v-if="dialogConfig.showPrimaryButton"
                variant="on-dark-primary"
                size="lg"
                @click="handlePrimaryButtonClick"
                data-test="enterprise-upgrade-download-btn"
                class="rounded-default! text-theme-accent! bg-white! px-8 py-2.5 text-sm font-bold! [letter-spacing:0.01875rem] shadow-md transition-all duration-300 [transition-timing-function:cubic-bezier(0.4,0,0.2,1)] hover:[transform:translateY(-0.1875rem)_scale(1.02)] hover:shadow-lg active:[transform:translateY(-1px)_scale(0.98)]"
              >
                <!-- eslint-enable local/no-hardcoded-px -->
                {{ dialogConfig.primaryButtonText }}
                <template v-if="dialogConfig.primaryButtonIcon" #icon-right>
                  <OIcon :name="dialogConfig.primaryButtonIcon" size="sm" />
                </template>
              </OButton>
              <OButton
                v-if="dialogConfig.showContactSales"
                variant="on-dark-ghost"
                size="lg"
                @click="contactSales"
                class="rounded-default! border-2 border-[rgba(255,255,255,0.3)] bg-transparent px-6 py-2.5 text-sm font-semibold! [letter-spacing:0.0125rem] transition-all duration-300 hover:[transform:translateX(0.25rem)] hover:border-[rgba(255,255,255,0.5)] hover:bg-[rgba(255,255,255,0.15)] active:[transform:scale(0.96)]"
              >
                {{ t("about.enterprise_offer.buttons.contact_sales") }}
              </OButton>
              <OButton
                v-else
                variant="on-dark-ghost"
                size="lg"
                @click="openDocsLink"
                data-test="enterprise-upgrade-learn-more-btn"
                class="rounded-default! border-2 border-[rgba(255,255,255,0.3)] bg-transparent px-6 py-2.5 text-sm font-semibold! [letter-spacing:0.0125rem] transition-all duration-300 hover:[transform:translateX(0.25rem)] hover:border-[rgba(255,255,255,0.5)] hover:bg-[rgba(255,255,255,0.15)] active:[transform:scale(0.96)]"
              >
                {{ t("about.enterprise_offer.buttons.learn_more") }}
              </OButton>
            </div>
          </div>
        </div>

        <!-- Right Panel - Features List -->
        <EnterpriseOfferFeatureGrid
          :is-cloud-layout="dialogConfig.isCloudLayout"
          :features-title="dialogConfig.featuresTitle"
          :features-subtitle="dialogConfig.featuresSubtitle"
          :core-features="coreFeatures"
          :enterprise-features="enterpriseFeatures"
          @open-feature="openFeaturePage"
        />
      </div>

      <div
        v-if="canHideFeatures"
        class="border-border-default bg-surface-base flex shrink-0 flex-col gap-1 border-t px-6 py-3"
        data-test="enterprise-upgrade-hide-features-row"
      >
        <OSwitch
          :model-value="hidden"
          :label="t('enterpriseFeature.hideOnDevice')"
          aria-describedby="enterprise-upgrade-hide-features-help"
          data-test="enterprise-upgrade-hide-features"
          @update:model-value="onHideFeatures"
        />
        <p id="enterprise-upgrade-hide-features-help" class="text-text-secondary text-xs">
          {{ t("enterpriseFeature.hideOnDeviceHelp") }}
        </p>
      </div>
    </div>
  </ODialog>
</template>

<script lang="ts">
import { defineComponent, ref, computed, watch, defineAsyncComponent } from "vue";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import config from "@/aws-exports";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";
import { toast } from "@/lib/feedback/Toast/useToast";
import EnterpriseOfferFeatureGrid from "@/components/EnterpriseOfferFeatureGrid.vue";
import { useEnterpriseOfferContent } from "@/composables/useEnterpriseOfferContent";
import { FREE_LIMIT_GB } from "@/utils/featureGate";
import { buildIngestionUsageChart } from "@/utils/ingestionUsageChart";

const ChartRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/panels/ChartRenderer.vue"),
);

export default defineComponent({
  name: "EnterpriseUpgradeDialog",
  components: {
    OIcon,
    ChartRenderer,
    OButton,
    ODialog,
    OSkeleton,
    OSwitch,
    EnterpriseOfferFeatureGrid,
  },
  props: {
    modelValue: {
      type: Boolean,
      default: false,
    },
  },
  emits: ["update:modelValue"],
  setup(props, { emit }) {
    const showDialog = ref(props.modelValue);
    const store = useStore();
    const { t } = useI18nTyped();
    const chartData = ref<any>(null);
    const dashboardRenderKey = ref(0);

    const onDialogHide = () => {
      emit("update:modelValue", false);
    };

    const { hidden, setHidden } = useHideEnterpriseFeatures();
    // Only an unlicensed OSS build has upsells to hide.
    const canHideFeatures = computed(
      () => config.isEnterprise !== "true" && config.isCloud !== "true",
    );
    const onHideFeatures = (value: unknown) => {
      if (value === true) {
        setHidden(true);
        toast({
          message: t("toastMessages.enterpriseFeatures.hiddenToast"),
          variant: "info",
          action: {
            label: t("toastMessages.enterpriseFeatures.undoHide"),
            handler: () => setHidden(false),
          },
        });
        showDialog.value = false;
        onDialogHide();
        return;
      }
      setHidden(false);
      toast({
        message: t("toastMessages.enterpriseFeatures.nowShown"),
        variant: "info",
      });
    };

    const {
      dialogConfig,
      coreFeatures,
      enterpriseFeatures,
      isDark,
      licenseData,
      isLoadingLicense,
      fetchLicenseData,
      openDownloadPage,
      openDocsLink,
      contactSales,
      openFeaturePage,
      navigateToLicense,
      handlePrimaryButtonClick,
    } = useEnterpriseOfferContent({ onBeforeNavigateAway: onDialogHide });

    // Function to get progress color based on percentage
    const getProgressColor = (percentage: number): string => {
      if (percentage >= 80) {
        return "red";
      } else if (percentage >= 60) {
        return "orange";
      } else {
        return "green";
      }
    };

    // Check if ingestion is unlimited
    const isIngestionUnlimited = computed(() => {
      return (
        licenseData.value?.license?.limits?.Ingestion?.typ === "Unlimited" &&
        !licenseData.value?.expired
      );
    });

    // Get ingestion limit value for threshold
    const ingestionLimitGB = computed(() => {
      if (isIngestionUnlimited.value) {
        return null; // No limit for unlimited plans
      }
      if (licenseData.value?.expired) return FREE_LIMIT_GB;
      return licenseData.value?.license?.limits?.Ingestion?.value || 100;
    });

    const generateUsageDashboard = () => {
      chartData.value = buildIngestionUsageChart(
        store.state.zoConfig?.ingestion_history,
        ingestionLimitGB.value,
        t,
        {
          line: "rgba(255, 255, 255, 0.3)",
          label: "rgba(255, 255, 255, 0.8)",
          split: "rgba(255, 255, 255, 0.1)",
        },
      );
      dashboardRenderKey.value++;
    };

    // Watch for dialog opening to fetch license data, then redraw the usage chart
    watch(showDialog, (newVal) => {
      if (newVal) {
        fetchLicenseData().then(generateUsageDashboard);
      }
    });

    return {
      showDialog,
      dialogConfig,
      coreFeatures,
      enterpriseFeatures,
      onDialogHide,
      canHideFeatures,
      hidden,
      onHideFeatures,
      openDownloadPage,
      openDocsLink,
      contactSales,
      openFeaturePage,
      navigateToLicense,
      handlePrimaryButtonClick,
      getProgressColor,
      isLoadingLicense,
      licenseData,
      chartData,
      dashboardRenderKey,
      isIngestionUnlimited,
      isDark,
      t,
      Math,
    };
  },
  watch: {
    modelValue(newVal) {
      this.showDialog = newVal;
    },
    showDialog(newVal) {
      if (!newVal) {
        this.$emit("update:modelValue", false);
      }
    },
  },
});
</script>

<style scoped>
/* keep(lib-override): strip the gridstack widget's default border inside the usage chart
   (.grid-stack-item-content is gridstack-generated DOM, not addressable via template utilities) */
.usage-chart-container :deep(.grid-stack-item-content) {
  border: 0 !important;
}
</style>
