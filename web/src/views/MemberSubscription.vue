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
  <div class="rounded-default">
    <div class="my-10 w-full text-center text-(length:--text-3xl)">
      {{ t("billing.memberSubscription.title") }}
    </div>
    <div v-if="status == 'processing'">{{ message }}</div>
    <div v-else-if="status == 'error' && error == ''" class="text-center">
      {{ t("billing.memberSubscription.errorProcessing") }}<br /><br />
    </div>

    <SanitizedHtmlRenderer
      v-else-if="status == 'error' && error !== ''"
      :htmlContent="error"
      class="mx-auto w-[70%] text-left text-base leading-7.5"
    />

    <SsoCodeDialog
      v-else-if="status == 'code' && codeAsk"
      :org="codeAsk.org"
      :email="codeAsk.email"
      @close="leave"
      @joined="joinedByCode"
    />

    <div v-else>{{ t("billing.memberSubscription.thankYou") }}</div>

    <!-- <div
      v-if="status == 'error' && error !== ''"
      class="subscription_message"
    >
      <b>Please click the button below to proceed with your subscription after taking above mentioned action.</b><br />
      <OButton variant="primary" class="mt-3" @click="ProcessSubscription(queryString, 'confirm')">Confirm Member Subscription</OButton>
    </div> -->
  </div>
</template>

<script lang="ts">
import { defineComponent } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { useLocalOrganization, getPath } from "../utils/zincutils";

import organizationsService from "../services/organizations";
import SanitizedHtmlRenderer from "@/components/SanitizedHtmlRenderer.vue";
import SsoCodeDialog from "@/components/login/SsoCodeDialog.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useI18nTyped } from "@/types/i18n";

export default defineComponent({
  name: "PageUser",
  components: {
    SanitizedHtmlRenderer,
    SsoCodeDialog,
  },
  data() {
    return {
      status: "processing",
      message: this.t("billing.pleaseWaitProcessingRequest"),
      error: "",
      queryString: this.$route.hash.split("=")[1],
      subKey: "",
      codeAsk: null as { org: string; email: string } | null,
    };
  },
  created() {
    const propArr = this.$route.hash.substring(1);
    const params = new URLSearchParams(propArr);
    const sub_key = params.get("sub_key");
    this.subKey = sub_key ?? "";
    this.ProcessSubscription(sub_key, "confirm");
  },
  methods: {
    joinedByCode() {
      const org = this.codeAsk?.org ?? "";
      this.status = "completed";
      toast({ variant: "success", message: this.t("login.ssoCode.joined", { org }) });
      const invited = new URLSearchParams(this.$route.hash.substring(1)).get("org_id") ?? "";
      window.location.href = this.organizationsPath() + "?org_identifier=" + invited;
    },
    leave() {
      window.location.href = this.organizationsPath();
    },
    organizationsPath(): string {
      return this.$router.resolve({ name: "organizations" }).href || getPath();
    },
    async ProcessSubscription(s: any, action: string) {
      const baseURL = getPath();
      const route = this.$router.resolve({ name: "organizations" });
      const redirectURI = route.href || baseURL;
      const hash = this.$route.hash.substring(1);
      const params = new URLSearchParams(hash);
      const invited_org_id = params.get("org_id");
      this.status = "processing";
      await organizationsService
        .process_subscription(s, action, invited_org_id ?? "")
        .then((res) => {
          // 202 with `proof: code`: the server emailed a code that proves the address first.
          if (res.status === 202 && res.data?.proof === "code") {
            this.codeAsk = { org: res.data.org ?? "", email: res.data.email ?? "" };
            this.status = "code";
            return res;
          }
          this.status = "completed";
          toast({
            variant: "success",
            message: res.data.message,
          });

          if (Object.prototype.hasOwnProperty.call(res.data, "data")) {
            res.data.data.label = res.data.data.name;
            useLocalOrganization(res.data.data);

            window.location.href = redirectURI + "?org_identifier=" + invited_org_id;
          } else {
            window.location.href = redirectURI + "?org_identifier=" + invited_org_id;
          }
          return res;
        })
        .catch((e) => {
          this.status = "error";
          this.error = (e?.response?.data?.message ?? "").replaceAll("[BASE_URL]", baseURL);
        });
    },
  },
  setup() {
    const $store = useStore();
    const $router = useRouter();
    const { t } = useI18nTyped();

    return {
      $router,
      $store,
      t,
    };
  },
});
</script>
