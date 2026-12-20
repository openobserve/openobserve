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
import { useStore } from "vuex";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { useI18nTyped } from "@/types/i18n";
import { ssoLinkMinutes } from "@/utils/ssoLink";
import SsoCodeFields from "./SsoCodeFields.vue";
import { useSsoCode } from "./useSsoCode";

// Every refused SSO sign-in gets the same words, whatever the reason, and a first sign-up its
// own set; only the masked email differs, and no sign-in method is named.
const props = defineProps<{
  /** `admin` while this instance cannot email codes; a first sign-up is told to retry instead. */
  mode: "code" | "admin";
  hint: string;
  /** A first sign-up confirms its email instead of adding a way to sign in. */
  signUp?: boolean;
}>();

const emit = defineEmits<{ continue: []; back: [] }>();

const store = useStore();
const { t } = useI18nTyped();
const code = useSsoCode(ssoLinkMinutes(store.state.zoConfig));
const words = computed(() =>
  props.signUp
    ? ({
        title: "login.ssoSignUpCode.title",
        body: "login.ssoSignUpCode.body",
        footnote: "login.ssoSignUpCode.footnote",
        successTitle: "login.ssoSignUpCode.successTitle",
        successBody: "login.ssoSignUpCode.successBody",
        adminTitle: "login.ssoSignUpCode.pausedTitle",
        adminBody: "login.ssoSignUpCode.pausedBody",
      } as const)
    : ({
        title: "login.ssoCode.title",
        body: "login.ssoCode.body",
        footnote: "login.ssoCode.footnote",
        successTitle: "login.ssoCode.successTitle",
        successBody: "login.ssoCode.successBody",
        adminTitle: "login.ssoCode.askAdminTitle",
        adminBody: "login.ssoCode.askAdminBody",
      } as const),
);
</script>

<template>
  <section v-if="props.mode === 'admin'" class="flex flex-col gap-4" data-test="sso-ask-admin">
    <h1 class="text-text-heading text-center text-xl font-semibold">
      {{ t(words.adminTitle) }}
    </h1>
    <i18n-t :keypath="words.adminBody" tag="p" class="text-text-body text-sm">
      <template #email
        ><b class="text-text-heading">{{ hint }}</b></template
      >
    </i18n-t>
    <OButton variant="ghost-primary" size="sm" data-test="sso-ask-admin-back" @click="emit('back')">
      {{ t("login.ssoCode.backToLogin") }}
    </OButton>
  </section>

  <section
    v-else-if="code.phase === 'success'"
    class="flex flex-col items-center gap-4"
    data-test="sso-code-success"
  >
    <h1 class="text-text-heading text-center text-xl font-semibold">
      {{ t(words.successTitle) }}
    </h1>
    <OIcon name="check-circle" size="xl" class="text-status-positive" />
    <p class="text-text-body text-center text-sm">
      {{ t(words.successBody) }}
    </p>
    <OButton
      variant="primary"
      size="sm-action"
      block
      data-test="sso-code-continue"
      @click="emit('continue')"
    >
      {{ t("login.ssoCode.continue") }}
    </OButton>
  </section>

  <section v-else class="flex flex-col" data-test="sso-code-page">
    <h1 class="text-text-heading pb-3 text-center text-xl font-semibold">
      {{ t(words.title) }}
    </h1>
    <i18n-t :keypath="words.body" tag="p" class="text-text-body pb-4 text-sm">
      <template #email
        ><b class="text-text-heading">{{ hint }}</b></template
      >
    </i18n-t>
    <label for="sso-code-input" class="text-text-heading pb-2 text-sm font-medium">
      {{ t("login.ssoCode.label") }}
    </label>
    <SsoCodeFields :code="code" input-id="sso-code-input" sign-in>
      <template #action>
        <OButton
          variant="primary"
          size="sm-action"
          block
          :disabled="!code.canVerify"
          data-test="sso-code-verify"
          @click="code.verify()"
        >
          {{
            code.phase === "verifying" ? t("login.ssoCode.verifying") : t("login.ssoCode.verify")
          }}
        </OButton>
      </template>
      <template #restart>
        <button
          type="button"
          class="text-accent cursor-pointer hover:underline"
          data-test="sso-code-back"
          @click="emit('back')"
        >
          {{ t("login.ssoCode.backToLogin") }}
        </button>
      </template>
    </SsoCodeFields>
    <p class="text-text-secondary pt-2 text-center text-xs" data-test="sso-code-footnote">
      {{ t(words.footnote) }}
    </p>
  </section>
</template>
