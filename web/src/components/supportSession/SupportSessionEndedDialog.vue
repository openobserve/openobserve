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

<!-- Every action fails once the root session is gone, so this can't be dismissed. -->
<template>
  <ODialog
    :open="supportSessionEnded"
    persistent
    :show-close="false"
    size="sm"
    :title="t('supportSessions.ended.title')"
    :primary-button-label="t('supportSessions.ended.signIn')"
    :primary-button-loading="signingIn"
    primary-button-data-test="support-session-ended-sign-in"
    data-test="support-session-ended-dialog"
    @click:primary="signIn"
  >
    <p class="text-text-body m-0 text-sm">{{ t("supportSessions.ended.body") }}</p>
  </ODialog>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { endSession } from "@/services/http";
import { getPath } from "@/utils/queryUtils";
import { supportSessionEnded } from "@/utils/supportSession";

const { t } = useI18nTyped();
const store = useStore();
const signingIn = ref(false);

// The reload after sign-out keeps this address, so the sign-in returns to Support sessions.
function signIn() {
  signingIn.value = true;
  const meta = encodeURIComponent(store.state.zoConfig?.meta_org || "_meta");
  window.history.replaceState(
    null,
    "",
    `${getPath()}settings/support_sessions?org_identifier=${meta}`,
  );
  void endSession();
}
</script>
