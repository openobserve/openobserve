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
    :open="open"
    size="lg"
    :title="t('settings.organizationManagementPage.contractInvoicesTitle', { name: orgName })"
    data-test="org-contract-invoices-dialog"
    @update:open="$emit('update:open', $event)"
  >
    <div class="flex flex-col gap-3">
      <!-- In the body, not the dialog subtitle: the subtitle is one cut line, and this sentence must be read whole. -->
      <p class="text-text-secondary text-sm" data-test="org-contract-invoices-subtitle">
        {{ t("settings.organizationManagementPage.contractInvoicesSubtitle") }}
      </p>
      <div
        v-if="loading && !invoices.length"
        class="text-text-secondary py-8 text-center text-sm"
        data-test="org-contract-invoices-loading"
      >
        {{ t("settings.organizationManagementPage.contractInvoicesLoading") }}
      </div>
      <div
        v-else-if="loadError"
        class="text-error py-8 text-center text-sm"
        data-test="org-contract-invoices-error"
      >
        {{ loadError }}
      </div>
      <div
        v-else-if="!invoices.length"
        class="text-text-secondary py-8 text-center text-sm"
        data-test="org-contract-invoices-empty"
      >
        {{ t("settings.organizationManagementPage.contractInvoicesEmpty") }}
      </div>
      <div v-else class="flex flex-col gap-1.5" data-test="org-contract-invoices-list">
        <div
          v-for="invoice in invoices"
          :key="invoice.invoice_id"
          class="rounded-default bg-surface-secondary flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2"
          :data-test="`org-contract-invoice-${invoice.invoice_id}`"
        >
          <div class="flex min-w-0 flex-1 basis-60 flex-col gap-0.5">
            <span
              class="text-text-body text-sm font-medium"
              data-test="org-contract-invoice-headline"
            >
              {{ headline(invoice) }}
            </span>
            <span class="text-text-secondary text-xs break-all">{{ invoice.invoice_id }}</span>
            <span
              v-for="line in invoice.lines ?? []"
              :key="line.meter"
              class="text-text-body text-xs"
              data-test="org-contract-invoice-line"
            >
              {{ lineText(line) }}
            </span>
            <span class="text-text-secondary text-xs" data-test="org-contract-invoice-recipients">
              {{
                invoice.recipients?.length
                  ? t("settings.organizationManagementPage.contractInvoiceRecipients", {
                      recipients: raw(invoice.recipients.join(", ")),
                    })
                  : t("settings.organizationManagementPage.contractInvoiceNoRecipients")
              }}
            </span>
          </div>
          <span
            class="text-text-body text-sm font-medium tabular-nums"
            data-test="org-contract-invoice-total"
          >
            ${{ invoice.total }}
          </span>
          <div class="flex flex-col items-end">
            <OBadge
              :variant="statusVariant(invoice.status)"
              size="sm"
              data-test="org-contract-invoice-status"
            >
              {{ statusLabel(invoice.status) }}
            </OBadge>
            <span class="text-text-secondary text-xs">
              {{
                invoice.sent_at
                  ? t("settings.organizationManagementPage.contractInvoiceSentAt", {
                      time: formatTime(invoice.sent_at),
                    })
                  : t("settings.organizationManagementPage.contractInvoiceNotSent")
              }}
            </span>
          </div>
          <OButton
            variant="outline"
            size="sm"
            :loading="resending === invoice.invoice_id"
            :disabled="!!resending"
            data-test="org-contract-invoice-resend-btn"
            @click="resend(invoice)"
          >
            {{ t("settings.organizationManagementPage.resendContractInvoice") }}
          </OButton>
        </div>
      </div>
    </div>
  </ODialog>
</template>

<script lang="ts">
import { defineComponent, ref, watch } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatOrgRange, formatOrgTime } from "@/utils/formatters";
import {
  meterLabel,
  meterLabels,
  overagePrice,
  quantity,
} from "@/enterprise/components/billings/contractMeters";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import OrganizationServices from "@/services/organizations";
import { toast } from "@/lib/feedback/Toast/useToast";

/** One meter of an invoice: what was included, used and billed over it. */
export interface ContractInvoiceLine {
  meter: string;
  unit: string;
  included: number;
  used: number;
  overage: number;
  unit_amount: string;
  divide_by: number;
  amount: string;
}

export interface ContractInvoice {
  invoice_id: string;
  lines?: ContractInvoiceLine[];
  contract_id: string;
  org_id: string;
  window_kind: string;
  window_start: number;
  window_end: number;
  total: string;
  recipients: string[];
  status: "pending" | "sent" | "failed";
  sent_at: number | null;
  updated_at: number;
}

export default defineComponent({
  name: "OrgContractInvoicesDialog",
  components: { ODialog, OButton, OBadge },
  props: {
    open: { type: Boolean, required: true },
    orgId: { type: String, required: true },
    orgName: { type: String, default: "" },
  },
  emits: ["update:open"],
  setup(props) {
    const { t } = useI18nTyped();
    const store = useStore();
    const invoices = ref<ContractInvoice[]>([]);
    const loading = ref(false);
    const loadError = ref("");
    const resending = ref("");

    const metaOrg = () => store.state.selectedOrganization.identifier;

    const load = async () => {
      loading.value = true;
      loadError.value = "";
      try {
        const res = await OrganizationServices.list_contract_invoices(metaOrg(), props.orgId);
        invoices.value = res.data;
      } catch (error: any) {
        invoices.value = [];
        loadError.value =
          error.response?.data?.message ||
          t("settings.organizationManagementPage.contractInvoicesLoadError");
      } finally {
        loading.value = false;
      }
    };

    const resend = async (invoice: ContractInvoice) => {
      resending.value = invoice.invoice_id;
      const dismiss = toast({
        variant: "loading",
        message: t("settings.organizationManagementPage.resendingContractInvoice"),
        timeout: 0,
      });
      try {
        const res = await OrganizationServices.resend_contract_invoice(
          metaOrg(),
          props.orgId,
          invoice.invoice_id,
        );
        invoices.value = invoices.value.map((i) =>
          i.invoice_id === invoice.invoice_id ? res.data : i,
        );
        toast({
          variant: "success",
          message: t("settings.organizationManagementPage.contractInvoiceResent", {
            id: invoice.invoice_id,
          }),
          timeout: 5000,
        });
      } catch (error: any) {
        toast({
          variant: "error",
          message:
            error.response?.data?.message ||
            t("settings.organizationManagementPage.resendContractInvoiceError"),
          timeout: 5000,
        });
      } finally {
        dismiss();
        resending.value = "";
      }
    };

    const formatTime = (micros: number): string =>
      formatOrgTime(micros / 1000, { timeZone: "UTC", showZone: true });

    // Contract windows close on UTC boundaries, so the period reads in UTC whatever the org's zone is.
    const headline = (invoice: ContractInvoice): I18nText =>
      t("settings.organizationManagementPage.contractInvoiceHeadline", {
        period: raw(
          formatOrgRange(invoice.window_start / 1000, invoice.window_end / 1000, {
            timeZone: "UTC",
          }),
        ),
        meters: meterLabels(
          (invoice.lines ?? []).map((line) => line.meter),
          t,
        ),
      });

    const lineText = (line: ContractInvoiceLine): I18nText =>
      t("settings.organizationManagementPage.contractInvoiceLine", {
        meter: meterLabel(line.meter, t),
        used: quantity(line.unit, line.used, t),
        included: quantity(line.unit, line.included, t),
        over: quantity(line.unit, line.overage, t),
        price: overagePrice({ ...line, until: 0 }, t),
        amount: raw(line.amount),
      });

    const statusVariant = (status: ContractInvoice["status"]): BadgeVariant => {
      if (status === "sent") return "success-soft";
      if (status === "failed") return "error-soft";
      return "warning-soft";
    };

    const statusLabel = (status: ContractInvoice["status"]): string => {
      if (status === "sent")
        return t("settings.organizationManagementPage.contractInvoiceStatusSent");
      if (status === "failed")
        return t("settings.organizationManagementPage.contractInvoiceStatusFailed");
      return t("settings.organizationManagementPage.contractInvoiceStatusPending");
    };

    watch(
      () => [props.open, props.orgId],
      ([open]) => {
        if (open) load();
      },
      { immediate: true },
    );

    return {
      t,
      invoices,
      loading,
      loadError,
      resending,
      resend,
      formatTime,
      headline,
      lineText,
      raw,
      statusVariant,
      statusLabel,
    };
  },
});
</script>
