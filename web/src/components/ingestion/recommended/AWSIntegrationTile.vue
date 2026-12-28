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
  <OCard
    class="border-border rounded-default flex h-full flex-col border transition-all duration-200 ease-in-out hover:-translate-y-0.5 hover:shadow-lg"
  >
    <OCardSection class="flex-1 p-4 pb-2">
      <div class="mb-2 flex items-start justify-between">
        <div class="text-text-heading text-base leading-snug font-semibold">
          {{ integration.displayName }}
        </div>
        <OButton
          v-if="integration.documentationUrl"
          variant="ghost"
          size="icon-circle-sm"
          @click="handleDocumentation()"
          class="docs-btn opacity-70 transition-opacity duration-200 ease-in-out hover:opacity-100"
          :data-test="`aws-${integration.id}-docs-btn`"
        >
          <OIcon name="description" size="sm" />
          <OTooltip :content="t('ingestion.awsSetup.viewDocumentation')" />
        </OButton>
      </div>
      <div class="text-text-secondary mb-3 min-h-[3em] text-sm leading-normal">
        {{ t(integration.descriptionKey) }}
      </div>
    </OCardSection>

    <OCardActions align="left" class="px-4 pb-4">
      <!-- Add Source Button -->
      <OButton
        v-if="hasCloudFormation"
        variant="primary"
        size="sm"
        @click="handleAddSource()"
        class="flex-1"
        :data-test="`aws-${integration.id}-add-source-btn`"
        >{{ t("ingestion.awsSetup.addSource") }}</OButton
      >
      <!-- Documentation Button (only shown if no CloudFormation) -->
      <OButton
        v-else-if="integration.documentationUrl"
        variant="primary"
        size="sm"
        @click="handleDocumentation()"
        class="flex-1"
        :data-test="`aws-${integration.id}-documentation-btn`"
        >{{ t("ingestion.awsSetup.documentation") }}</OButton
      >
      <!-- Add Dashboard Button -->
      <OTooltip v-if="dashboardsLocked" :content="dashboardsLockedReason">
        <span class="inline-flex flex-1">
          <OButton
            variant="outline"
            size="sm"
            icon-left="lock"
            disabled
            class="flex-1"
            :data-test="`aws-${integration.id}-add-dashboard-btn`"
            >{{ t("ingestion.awsSetup.addDashboard") }}</OButton
          >
        </span>
      </OTooltip>
      <OButton
        v-else
        variant="outline"
        size="sm"
        @click="handleAddDashboard"
        :disabled="!integration.hasDashboard || !integration.dashboardGithubUrl"
        class="flex-1"
        :data-test="`aws-${integration.id}-add-dashboard-btn`"
        >{{ t("ingestion.awsSetup.addDashboard") }}</OButton
      >
    </OCardActions>

    <!-- Unified Integration Method Selection Dialog -->
    <ODialog
      data-test="aws-integration-tile-template-dialog"
      v-model:open="showTemplateDialog"
      size="sm"
      :title="t('ingestion.awsSetup.chooseMethod')"
      :secondary-button-label="t('common.cancel')"
      @click:secondary="showTemplateDialog = false"
    >
      <div class="mb-3 text-sm font-medium">
        {{
          t("ingestion.awsSetup.chooseMethodPrompt", {
            service: integration.displayName,
          })
        }}
      </div>
      <ul class="aws-integration-options-list m-0 flex list-none flex-col p-0">
        <!-- CloudFormation Templates -->
        <li
          v-for="(template, index) in integration.cloudFormationTemplates"
          :key="`cf-${index}`"
          class="mb-2"
        >
          <button
            type="button"
            class="rounded-default border-border hover:bg-muted/50 focus-visible:ring-focus-ring-accent flex w-full cursor-pointer items-center gap-2 border bg-transparent px-3 py-2 text-start focus-visible:ring-2 focus-visible:outline-none"
            :data-test="`aws-${integration.id}-template-option-${index}`"
            @click="handleTemplateSelection(template)"
          >
            <span class="flex min-w-0 flex-1 flex-col">
              <span class="text-sm font-medium">
                {{ template.name }}
              </span>
              <span class="text-muted-foreground mt-1 block text-xs">
                {{ t(template.descriptionKey) }}
              </span>
            </span>
            <OIcon name="chevron-right" size="sm" class="ms-auto shrink-0" />
          </button>
        </li>

        <!-- Component Options -->
        <li
          v-for="(option, index) in integration.componentOptions"
          :key="`comp-${index}`"
          class="mb-2"
        >
          <button
            type="button"
            class="rounded-default border-border hover:bg-muted/50 focus-visible:ring-focus-ring-accent flex w-full cursor-pointer items-center gap-2 border bg-transparent px-3 py-2 text-start focus-visible:ring-2 focus-visible:outline-none"
            :data-test="`aws-${integration.id}-component-option-${index}`"
            @click="handleComponentSelection(option)"
          >
            <span class="flex min-w-0 flex-1 flex-col">
              <span class="text-sm font-medium">
                {{ option.name }}
              </span>
              <span class="text-muted-foreground mt-1 block text-xs">
                {{ t(option.descriptionKey) }}
              </span>
            </span>
            <OIcon name="chevron-right" size="sm" class="ms-auto shrink-0" />
          </button>
        </li>
      </ul>
    </ODialog>

    <!-- Component Display Dialog -->
    <ODialog
      data-test="aws-integration-tile-content-dialog"
      v-model:open="showComponentContent"
      size="xl"
      :title="raw(selectedComponentTitle)"
    >
      <component
        :is="selectedComponent"
        :currOrgIdentifier="organizationId"
        :currUserEmail="userEmail"
      />
    </ODialog>
  </OCard>
</template>

<script lang="ts">
import { defineComponent, type PropType, ref, computed, shallowRef } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import OCardActions from "@/lib/core/Card/OCardActions.vue";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import type {
  AWSIntegration,
  CloudFormationTemplate,
  ComponentOption,
} from "@/utils/awsIntegrations";
import { generateCloudFormationURL } from "@/utils/awsIntegrations";
import { getEndPoint, getIngestionURL } from "@/utils/zincutils";
import analytics from "@/services/product_analytics";
import dashboardsService from "@/services/dashboards";
import { createDashboardMutation } from "@/services/dashboards.queries";
import { folderKeys } from "@/services/common.querykeys";
import { dashboardKeys } from "@/services/dashboards.querykeys";
import { useMutation } from "@tanstack/vue-query";
import { useOrgId } from "@/composables/query";
import { queryClient } from "@/composables/query/queryClient";
import WindowsConfig from "./WindowsConfig.vue";
import LinuxConfig from "./LinuxConfig.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { useLicenseLock } from "@/composables/useFeatureLock";

export default defineComponent({
  name: "AWSIntegrationTile",
  components: { OButton, ODialog, OIcon, OTooltip, OCard, OCardSection, OCardActions },
  props: {
    integration: {
      type: Object as PropType<AWSIntegration>,
      required: true,
    },
  },
  setup(props) {
    const { t } = useI18nTyped();
    const store = useStore();
    const { confirm } = useConfirmDialog();
    const router = useRouter();
    const dashboardOrgId = useOrgId();
    const createDashboard = useMutation(() => createDashboardMutation(dashboardOrgId.value));
    const { locked: dashboardsLocked, lockedReason: dashboardsLockedReason } =
      useLicenseLock("dashboards");
    const showTemplateDialog = ref(false);
    const showComponentContent = ref(false);
    const selectedComponent = shallowRef<any>(null);
    const selectedComponentTitle = ref("");

    // Map component names to actual components
    const componentMap: Record<string, any> = {
      WindowsConfig,
      LinuxConfig,
    };

    // Get organization and user details
    const organizationId = computed(() => store.state?.selectedOrganization?.identifier || "");
    const userEmail = computed(() => store.state?.userInfo?.email || "");

    // Check if integration has CloudFormation template(s) or component options
    const hasCloudFormation = computed(() => {
      return !!(
        props.integration.cloudFormationTemplate ||
        (props.integration.cloudFormationTemplates &&
          props.integration.cloudFormationTemplates.length > 0) ||
        (props.integration.componentOptions && props.integration.componentOptions.length > 0)
      );
    });

    // Get endpoint information during setup (not inside click handler)
    let endpoint: any = null;
    try {
      const ingestionURL = getIngestionURL();
      endpoint = getEndPoint(ingestionURL);
    } catch (e) {
      console.error("Error getting endpoint during setup:", e);
    }

    const handleAddSource = () => {
      const hasTemplates =
        props.integration.cloudFormationTemplates &&
        props.integration.cloudFormationTemplates.length > 0;
      const hasComponents =
        props.integration.componentOptions && props.integration.componentOptions.length > 0;
      const templateCount = hasTemplates ? props.integration.cloudFormationTemplates!.length : 0;
      const componentCount = hasComponents ? props.integration.componentOptions!.length : 0;
      const totalOptions = templateCount + componentCount;

      // If both templates and components exist, or multiple of one type, show dialog
      if (totalOptions > 1) {
        showTemplateDialog.value = true;
        return;
      }

      // Single component option
      if (hasComponents && componentCount === 1) {
        handleComponentSelection(props.integration.componentOptions![0]);
        return;
      }

      // Single template option
      if (hasTemplates && templateCount === 1) {
        openCloudFormationURL(props.integration.cloudFormationTemplates![0].url);
        return;
      }

      // Otherwise use the single cloudFormationTemplate string
      if (props.integration.cloudFormationTemplate) {
        openCloudFormationURL(props.integration.cloudFormationTemplate);
      }
    };

    const handleComponentSelection = (option: ComponentOption) => {
      showTemplateDialog.value = false;
      selectedComponent.value = componentMap[option.component];
      selectedComponentTitle.value = `${props.integration.displayName} - ${option.name}`;
      showComponentContent.value = true;

      // Track analytics
      analytics.track("AWS Component Config Opened", {
        service: props.integration.name,
        platform: option.name,
        integration_id: props.integration.id,
      });
    };

    const handleTemplateSelection = (template: CloudFormationTemplate) => {
      showTemplateDialog.value = false;
      openCloudFormationURL(template.url);
    };

    const openCloudFormationURL = (templateUrl: string) => {
      try {
        // Validate endpoint
        if (!endpoint?.url) {
          console.error("Invalid endpoint:", endpoint);
          toast({
            variant: "error",
            message: t(
              "toastMessages.recommended.invalidIngestionEndpointPleaseCheckConfiguration",
            ),
          });
          return;
        }

        // Get organization details
        const organizationId = store.state?.selectedOrganization?.identifier;
        const email = store.state?.userInfo?.email;
        const passcode = store.state?.organizationData?.organizationPasscode;

        // Validate required data
        if (!organizationId || !email || !passcode) {
          console.error("Missing required data:", {
            organizationId,
            email,
            hasPasscode: !!passcode,
          });
          toast({
            variant: "error",
            message: t("toastMessages.recommended.missingOrganizationCredentialsPleaseRefreshThe"),
          });
          return;
        }

        // Generate base64 encoded access key
        const accessKey = btoa(`${email}:${passcode}`);

        // Create a temporary integration object with the selected template
        const tempIntegration = {
          ...props.integration,
          cloudFormationTemplate: templateUrl,
        };

        // Generate CloudFormation URL
        const cloudFormationURL = generateCloudFormationURL(
          tempIntegration,
          organizationId,
          `${endpoint.url}/aws/${organizationId}/default/_kinesis_firehose`,
          accessKey,
        );

        if (!cloudFormationURL) {
          toast({
            variant: "warning",
            message: t("toastMessages.recommended.cloudformationTemplateNotAvailableYet"),
          });
          return;
        }

        // Open AWS Console in new tab
        window.open(cloudFormationURL, "_blank", "noopener,noreferrer");

        // Track analytics
        analytics.track("AWS Integration Started", {
          service: props.integration.name,
          category: props.integration.category,
          integration_id: props.integration.id,
        });

        toast({
          variant: "info",
          message: t("toastMessages.recommended.openingAwsConsoleToSetUp", {
            name: props.integration.displayName,
          }),
        });
      } catch (error) {
        console.error("Error generating CloudFormation URL:", error);
        toast({
          variant: "error",
          message: t("toastMessages.recommended.errorOpeningAwsConsole", {
            error: error instanceof Error ? error.message : t("search.unknownError"),
          }),
          timeout: 5000,
        });
      }
    };

    const ensureIntegrationsFolderExists = async (orgId: string) => {
      try {
        // Get all folders
        const foldersResponse = await dashboardsService.list_Folders(orgId);
        const folders = foldersResponse.data?.list || [];

        // Check if "AWS" folder exists
        let awsFolder = folders.find((f: any) => f.name === "AWS");

        if (!awsFolder) {
          // Create "AWS" folder
          const createResponse = await dashboardsService.new_Folder(orgId, {
            name: "AWS",
            description: "AWS service dashboards",
          });
          awsFolder = createResponse.data;
          // The dashboard mutation's scope does not cover folders, so the new folder would never reach the rail's cache.
          await queryClient.invalidateQueries({ queryKey: folderKeys.all(orgId) });
        }

        return awsFolder.folderId;
      } catch (error) {
        console.error("Error ensuring folders exist:", error);
        throw error;
      }
    };

    const importDashboard = async (
      dashboardJson: any,
      folderId: string,
      orgId: string,
      existingDashboardId?: string,
    ) => {
      // If replacing existing dashboard, delete it first
      if (existingDashboardId) {
        try {
          await dashboardsService.delete(orgId, existingDashboardId, folderId);
          // Dropped here as well as by the create's mutation: if the create fails, the list must not keep the deleted row.
          void queryClient.invalidateQueries({ queryKey: dashboardKeys.all(orgId) });
          // Wait a moment to ensure deletion completes
          await new Promise((resolve) => setTimeout(resolve, 500));
        } catch (deleteError) {
          console.error("Error deleting existing dashboard:", deleteError);
          throw new Error(
            t("toastMessages.recommended.failedToDeleteExistingDashboard", {
              error: deleteError instanceof Error ? deleteError.message : t("common.unknownError"),
            }),
          );
        }
      }

      await createDashboard.mutateAsync({ json: dashboardJson, folderId });
      analytics.track("dashboard_created");
    };

    const handleAddDashboard = async () => {
      if (
        dashboardsLocked.value ||
        !props.integration.hasDashboard ||
        !props.integration.dashboardGithubUrl
      ) {
        return;
      }

      try {
        const orgId = store.state.selectedOrganization.identifier;

        // Step 1: Ensure folders exist
        const folderId = await ensureIntegrationsFolderExists(orgId);

        // Step 2: Download dashboard JSON to get the actual title
        const response = await fetch(props.integration.dashboardGithubUrl);
        if (!response.ok) {
          throw new Error(
            t("toastMessages.recommended.failedToFetchDashboard", {
              error: response.statusText,
            }),
          );
        }
        const dashboardJson = await response.json();
        const dashboardTitle = dashboardJson.title || props.integration.displayName;

        // Step 3: Check if dashboard already exists by listing all dashboards in the folder
        const dashboardsResponse = await dashboardsService.list(
          0,
          1000,
          "name",
          false,
          "",
          orgId,
          folderId,
          "",
        );

        const existingDashboard = dashboardsResponse.data?.dashboards?.find(
          (d: any) => d.title === dashboardTitle,
        );

        // Get dashboard ID - could be dashboardId, dashboard_id, or id
        const existingDashboardId =
          existingDashboard?.dashboardId ||
          existingDashboard?.dashboard_id ||
          existingDashboard?.id;

        if (existingDashboard) {
          // Ask user if they want to replace the existing dashboard
          const ok = await confirm({
            title: t("ingestion.awsSetup.dashboardExistsTitle"),
            messageKeypath: "ingestion.awsSetup.dashboardExistsMessage",
            messageName: props.integration.displayName,
            confirmLabel: t("common.replace"),
            confirmVariant: "destructive",
          });
          if (!ok) return;

          // User chose to replace
          const loadingNotif = toast({
            message: t("toastMessages.recommended.replacingDashboard"),
            timeout: 0,
            variant: "loading",
          });

          try {
            await importDashboard(dashboardJson, folderId, orgId, existingDashboardId);

            loadingNotif();
            toast({
              variant: "success",
              message: t("toastMessages.recommended.dashboardForReplacedSuccessfully", {
                name: props.integration.displayName,
              }),
              timeout: 5000,
              action: {
                label: t("toastMessages.recommended.viewDashboard"),
                handler: () => router.push(`/dashboards?org_identifier=${orgId}`),
              },
            });

            // Track analytics
            analytics.track("AWS Dashboard Replaced", {
              service: props.integration.name,
              integration_id: props.integration.id,
            });
          } catch (error) {
            loadingNotif();
            console.error("Error replacing dashboard:", error);
            toast({
              variant: "error",
              message: t("toastMessages.recommended.failedToReplaceDashboard", {
                error: error instanceof Error ? error.message : t("search.unknownError"),
              }),
              timeout: 5000,
            });
          }
          return;
        }

        // No existing dashboard, proceed with import
        const loadingNotif = toast({
          message: t("toastMessages.recommended.importingDashboard"),
          timeout: 0,
          variant: "loading",
        });

        await importDashboard(dashboardJson, folderId, orgId);

        loadingNotif();
        toast({
          variant: "success",
          message: t("toastMessages.recommended.dashboardForImportedSuccessfully", {
            name: props.integration.displayName,
          }),
          timeout: 5000,
          action: {
            label: t("toastMessages.recommended.viewDashboard"),
            handler: () => router.push(`/dashboards?org_identifier=${orgId}`),
          },
        });

        // Track analytics
        analytics.track("AWS Dashboard Imported", {
          service: props.integration.name,
          integration_id: props.integration.id,
        });
      } catch (error) {
        console.error("Error importing dashboard:", error);
        toast({
          variant: "error",
          message: t("toastMessages.recommended.failedToImportDashboard", {
            error: error instanceof Error ? error.message : t("search.unknownError"),
          }),
          timeout: 5000,
        });
      }
    };

    const handleDocumentation = () => {
      if (!props.integration.documentationUrl) {
        return;
      }

      // Track analytics
      analytics.track("AWS Documentation Opened", {
        service: props.integration.name,
        integration_id: props.integration.id,
        documentation_url: props.integration.documentationUrl,
      });

      // Open documentation in new tab
      window.open(props.integration.documentationUrl, "_blank", "noopener,noreferrer");
    };

    return {
      raw,
      t,
      handleAddSource,
      handleAddDashboard,
      dashboardsLocked,
      dashboardsLockedReason,
      handleDocumentation,
      handleTemplateSelection,
      handleComponentSelection,
      showTemplateDialog,
      showComponentContent,
      selectedComponent,
      selectedComponentTitle,
      organizationId,
      userEmail,
      hasCloudFormation,
    };
  },
});
</script>
