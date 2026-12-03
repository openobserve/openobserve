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
  <OPageLayout
    :title="t('iam.invitations')"
    :subtitle="t('iam.invitationList.subtitle')"
    icon="mail"
    bleed
  >
    <div class="min-h-0 w-full flex-1 overflow-hidden">
      <div class="bg-card-glass-bg h-full">
        <OTable
          :data="invitations"
          :columns="columns"
          row-key="token"
          :loading="loading"
          :forbidden="forbidden"
          v-model:global-filter="filterQuery"
          :show-global-filter="false"
          pagination="client"
          :page-size="20"
          sorting="client"
          filter-mode="client"
          :default-columns="false"
          show-index
          :enable-column-resize="true"
          :persist-columns="true"
          table-id="iam-invitations-list"
        >
          <template #toolbar>
            <div class="flex flex-1 items-center gap-2 max-md:contents">
              <OSearchInput
                v-model="filterQuery"
                :placeholder="t('invitation.search')"
                data-test="invitation-list-search-input"
                class="flex-1"
              />
            </div>
          </template>
          <template #toolbar-trailing>
            <OButton
              variant="outline"
              size="icon-toolbar"
              icon-left="refresh"
              :loading="loading"
              data-test="invitation-list-refresh-btn"
              @click="fetchPendingInvitations"
            >
              <OTooltip
                side="bottom"
                :content="t('common.refresh')"
                shortcut-id="iamInvitationsRefresh"
              />
            </OButton>
          </template>
          <template #empty>
            <OEmptyState
              size="hero"
              preset="no-invitations"
              :filtered="!!filterQuery"
              :hide-action="!filterQuery"
              @action="(id) => id === 'clear-filters' && (filterQuery = '')"
            />
          </template>
          <template #cell-role="{ row }">
            <OTag v-if="row.role" type="userRole" :value="row.role" />
            <span v-else class="text-text-muted">—</span>
          </template>
          <template #cell-inviter_id="{ row }">
            <OUserCell :value="row.inviter_id" />
          </template>
          <template #cell-expiry="{ row }">
            <OTimeCell
              :value="row.expires_at"
              unit="us"
              :timezone="store.state.timezone"
              :empty-label="raw('—')"
            />
          </template>
          <template #cell-actions="{ row }">
            <div class="flex items-center gap-2">
              <OButton
                variant="primary"
                size="sm"
                class="w-38 max-md:hidden"
                @click="acceptInvitation(row)"
                :data-test="`accept-invitation-${row.token}`"
              >
                {{ t("invitation.accept") }}
              </OButton>
              <OButton
                variant="secondary"
                size="sm"
                class="max-md:hidden"
                @click="rejectInvitation(row)"
                :data-test="`reject-invitation-${row.token}`"
              >
                {{ t("invitation.reject") }}
              </OButton>
              <ODropdown side="bottom" align="end">
                <template #trigger>
                  <OButton
                    :aria-label="t('common.moreActions')"
                    icon-left="more-vert"
                    variant="ghost"
                    size="icon-xs-sq"
                    class="md:hidden"
                    data-test="invitation-list-row-more-actions"
                    @click.stop
                  />
                </template>
                <ODropdownItem
                  class="md:hidden"
                  :data-test="`accept-invitation-${row.token}-menu`"
                  @select="acceptInvitation(row)"
                >
                  <span>{{ t("invitation.accept") }}</span>
                </ODropdownItem>
                <ODropdownItem
                  class="md:hidden"
                  :data-test="`reject-invitation-${row.token}-menu`"
                  @select="rejectInvitation(row)"
                >
                  <span>{{ t("invitation.reject") }}</span>
                </ODropdownItem>
              </ODropdown>
            </div>
          </template>
        </OTable>
      </div>
    </div>

    <ODialog
      data-test="invitation-list-accept-dialog"
      v-model:open="confirmAccept"
      size="xs"
      :title="t('invitation.confirmAcceptHead')"
      :secondary-button-label="t('invitation.cancel')"
      :primary-button-label="t('invitation.accept')"
      @click:secondary="confirmAccept = false"
      @click:primary="confirmAcceptInvitation"
    >
      <p>{{ t("invitation.confirmAcceptMsg", { org: selectedInvitation?.org_name }) }}</p>
    </ODialog>

    <SsoCodeDialog
      v-if="codeAsk"
      :org="codeAsk.invitation.org_name"
      :email="codeAsk.email"
      @close="codeAsk = null"
      @joined="joinedByCode"
    />

    <ODialog
      data-test="invitation-list-reject-dialog"
      v-model:open="confirmReject"
      size="xs"
      :title="t('invitation.confirmRejectHead')"
      :secondary-button-label="t('invitation.cancel')"
      :primary-button-label="t('invitation.reject')"
      primary-button-variant="destructive"
      @click:secondary="confirmReject = false"
      @click:primary="confirmRejectInvitation"
    >
      <i18n-t
        keypath="invitation.confirmRejectMsg"
        tag="p"
        data-test="invitation-list-reject-message"
      >
        <template #org
          ><span class="text-text-heading font-semibold break-all">{{
            selectedInvitation?.org_name
          }}</span></template
        >
      </i18n-t>
    </ODialog>
  </OPageLayout>
</template>

<script lang="ts">
import { defineComponent, ref, onMounted } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OUserCell from "@/lib/core/Table/cells/OUserCell.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { useStore } from "vuex";
import { useI18nTyped, raw } from "@/types/i18n";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import usersService from "@/services/users";
import organizationsService from "@/services/organizations";
import analytics from "@/services/product_analytics";
import { toast } from "@/lib/feedback/Toast/useToast";
import { forbiddenState, type ForbiddenState } from "@/utils/featureGate";
import { COL } from "@/lib/core/Table/OTable.types";
// Not the barrel: it re-exports the cheatsheet, whose assistant imports would ride into the entry chunk via Login.
import { useShortcuts } from "@/lib/vue-shortcut-manager/composables";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import SsoCodeDialog from "@/components/login/SsoCodeDialog.vue";

// Pending invitation row shape returned by GET /api/invites, enriched locally
// with the row index (`#`) and a formatted `expiry` label.
interface PendingInvitation {
  "#": string | number;
  token: string;
  org_id: string;
  org_name: string;
  role: string;
  inviter_id: string;
  expires_at: number;
  expiry: string;
}

export default defineComponent({
  name: "InvitationList",
  components: {
    OPageLayout,
    OEmptyState,
    OButton,
    ODropdown,
    ODropdownItem,
    OTooltip,
    OTag,
    OTimeCell,
    OUserCell,
    ODialog,
    OTable,
    OSearchInput,
    SsoCodeDialog,
  },
  props: {
    userEmail: {
      type: String,
      required: true,
    },
  },
  emits: ["invitations-processed"],
  setup(props, { emit }) {
    const store = useStore();
    const { t } = useI18nTyped();
    const invitations = ref<PendingInvitation[]>([]);
    const filterQuery = ref("");
    const confirmAccept = ref(false);
    const confirmReject = ref(false);
    const selectedInvitation = ref<PendingInvitation | null>(null);
    // The accept that asked for the emailed code; its dialog stays until joined or closed.
    const codeAsk = ref<{ invitation: PendingInvitation; email: string } | null>(null);

    const columns: OTableColumnDef[] = [
      {
        id: "org_name",
        header: t("invitation.organizationName"),
        accessorKey: "org_name",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.name,
        minSize: 160,
        meta: { align: "left", flex: true },
      },
      {
        id: "role",
        header: t("invitation.role"),
        accessorKey: "role",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.role,
        meta: { align: "left" },
      },
      {
        id: "inviter_id",
        header: t("invitation.invitedBy"),
        accessorKey: "inviter_id",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.owner,
        meta: { align: "left" },
      },
      {
        id: "expiry",
        header: t("invitation.expiry"),
        accessorKey: "expiry",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.duration,
        meta: { align: "left" },
      },
      {
        id: "actions",
        header: t("invitation.actions"),
        isAction: true,
        pinned: "right",
        size: 256,
        minSize: 256,
        maxSize: 256,
        meta: { align: "center", actionCount: 2, actionSize: "pill" },
      },
    ];
    const loading = ref(false);
    const forbidden = ref<ForbiddenState>(false);

    onMounted(() => {
      fetchPendingInvitations();
    });

    const fetchPendingInvitations = async () => {
      const dismiss = toast({
        variant: "loading",
        message: t("iam.invitationList.loadingPending"),
        timeout: 0,
      });

      loading.value = true;
      forbidden.value = false;
      try {
        const response = await usersService.getPendingInvites();

        invitations.value = response.data.data.map((invitation: any) => ({
          ...invitation,
          expiry: formatExpiry(invitation.expires_at),
        }));
        dismiss();
      } catch (error) {
        const e = error as { response?: { status?: number; data?: { message?: string } } };
        dismiss();
        forbidden.value = forbiddenState(e);
        if (!forbidden.value) {
          toast({
            message: raw(e.response?.data?.message || t("iam.invitationList.failedLoadPending")),
            variant: "error",
          });
        }
      } finally {
        loading.value = false;
      }
    };

    const formatExpiry = (expiryMicroseconds: number) => {
      // Convert microseconds to milliseconds for Date constructor
      try {
        const expiry = new Date(expiryMicroseconds / 1000);
        const now = new Date();
        const daysLeft = Math.ceil((expiry.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));

        if (daysLeft < 0) {
          return t("invitation.expired");
        } else if (daysLeft === 0) {
          return t("invitation.expiresToday");
        } else {
          return t("invitation.daysLeft", { days: daysLeft });
        }
      } catch {
        return t("invitation.expired");
      }
    };

    const acceptInvitation = (invitation: any) => {
      selectedInvitation.value = invitation;
      confirmAccept.value = true;
    };

    const rejectInvitation = (invitation: any) => {
      selectedInvitation.value = invitation;
      confirmReject.value = true;
    };

    // Refreshes the organizations, then moves into the joined one.
    const joined = async (selected: PendingInvitation) => {
      analytics.track("invitation_accepted", { source: "invitation_list" });
      const orgResponse = await organizationsService.list(0, 1000000, "name", false, "");
      store.dispatch("setOrganizations", orgResponse.data.data);
      const orgData = {
        identifier: selected.org_id,
        name: selected.org_name,
      };
      store.dispatch("setSelectedOrganization", orgData);
      emit("invitations-processed", {
        accepted: true,
        organization: orgData,
      });
    };

    const joinedByCode = async () => {
      const ask = codeAsk.value;
      codeAsk.value = null;
      if (!ask) return;
      toast({
        message: t("login.ssoCode.joined", { org: ask.invitation.org_name }),
        variant: "success",
      });
      try {
        await joined(ask.invitation);
      } catch {
        // The invite is accepted; a failed refresh only delays the org list.
      }
    };

    const confirmAcceptInvitation = async () => {
      const selected = selectedInvitation.value;
      if (!selected) return;
      confirmAccept.value = false;

      const dismiss = toast({
        variant: "loading",
        message: t("iam.invitationList.accepting"),
        timeout: 0,
      });

      try {
        const res = await organizationsService.process_subscription(
          selected.token,
          "confirm",
          selected.org_id,
        );
        // 202 with `proof: code`: the server emailed a code that proves the address first.
        if (res.status === 202 && res.data?.proof === "code") {
          dismiss();
          codeAsk.value = { invitation: selected, email: res.data.email ?? "" };
          return;
        }
        await joined(selected);
        dismiss();
        toast({
          message: t("iam.invitationList.acceptedSuccess"),
          variant: "success",
        });
      } catch (error) {
        const e = error as { response?: { data?: { message?: string } } };
        dismiss();
        toast({
          message: raw(e.response?.data?.message || t("iam.invitationList.failedAccept")),
          variant: "error",
        });
      }
    };

    const confirmRejectInvitation = async () => {
      const selected = selectedInvitation.value;
      if (!selected) return;
      confirmReject.value = false;

      const dismiss = toast({
        variant: "loading",
        message: t("iam.invitationList.rejecting"),
        timeout: 0,
      });

      try {
        await organizationsService.decline_subscription(selected.token);
        analytics.track("invitation_declined");
        dismiss();
        toast({
          message: t("iam.invitationList.rejectedSuccess"),
          variant: "success",
        });

        // Remove from list
        invitations.value = invitations.value.filter((inv) => inv.token !== selected.token);

        // If no more invitations, emit to parent
        if (invitations.value.length === 0) {
          emit("invitations-processed", { accepted: false, hasMore: false });
        }
      } catch (error) {
        const e = error as { response?: { data?: { message?: string } } };
        dismiss();
        toast({
          message: raw(e.response?.data?.message || t("iam.invitationList.failedReject")),
          variant: "error",
        });
      }
    };

    useShortcuts([
      {
        id: "iamInvitationsRefresh",
        handler: () => {
          if (!isInputFocused()) fetchPendingInvitations();
        },
      },
    ]);

    return {
      raw,
      t,
      store,
      invitations,
      filterQuery,
      columns,
      loading,
      forbidden,
      confirmAccept,
      confirmReject,
      selectedInvitation,
      codeAsk,
      joinedByCode,
      acceptInvitation,
      rejectInvitation,
      confirmAcceptInvitation,
      confirmRejectInvitation,
      fetchPendingInvitations,
      formatExpiry,
    };
  },
});
</script>
