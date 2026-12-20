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
import { useRoute } from "vue-router";
import SignInLayout from "@/components/login/SignInLayout.vue";
import McpOAuthStateCard from "@/components/mcpOAuth/McpOAuthStateCard.vue";
import { useI18nTyped } from "@/types/i18n";
import { failureText, mcpOAuthFailure } from "@/utils/mcpOAuth";

const route = useRoute();
const { t } = useI18nTyped();

const param = (value: unknown): string | null =>
  typeof value === "string" ? value : Array.isArray(value) ? String(value[0] ?? "") : null;

const failure = computed(() =>
  mcpOAuthFailure(
    param(route.query.code),
    param(route.query.reason),
    undefined,
    param(route.query.minutes),
  ),
);
</script>

<template>
  <SignInLayout :title="t('mcpOAuth.consent.pageTitle')" wide data-test="mcp-oauth-error-page">
    <McpOAuthStateCard :title="failureText(t, failure)" data-test="mcp-oauth-error" />
  </SignInLayout>
</template>
