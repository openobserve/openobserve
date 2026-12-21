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
    data-test="invite-members-dialog"
    :open="open"
    size="sm"
    :title="t('user.inviteMembers')"
    :sub-title="t('user.inviteMembersSubtitle')"
    :form-id="FORM_ID"
    :primary-button-label="t('user.sendInvites')"
    :secondary-button-label="members.length > 0 ? t('common.close') : t('user.cancel')"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <!-- OForm reads default-values once, so it mounts only after the role list settles. -->
    <OForm
      v-if="rolesSettled"
      :id="FORM_ID"
      ref="formRef"
      class="flex flex-col gap-5"
      :schema="schema"
      :default-values="defaults"
      @submit="onSubmit"
    >
      <div class="flex flex-col gap-2">
        <OFormInput
          name="email"
          :label="t('user.inviteEmailsLabel')"
          :help-text="members.length > 0 ? undefined : t('user.inviteEmailsHelp')"
          autocomplete="off"
          autofocus
          required
          data-test="invite-members-dialog-emails-input"
        />
        <div
          v-if="members.length > 0"
          class="rounded-default border-border-default bg-surface-subtle flex flex-col gap-2 border p-3 text-sm"
          role="status"
          data-test="invite-members-dialog-member-note"
        >
          <div class="flex items-start gap-2">
            <OIcon name="info" size="sm" class="text-text-secondary mt-0.5 shrink-0" />
            <span class="text-text-body min-w-0 flex-1">
              {{ memberNote }}
              <OButton
                v-if="members.length > 1"
                variant="link"
                size="xs"
                data-test="invite-members-dialog-member-list-toggle"
                @click="listOpen = !listOpen"
              >
                {{ listOpen ? t("user.memberHideList") : t("user.memberShowList") }}
              </OButton>
            </span>
            <OButton
              v-if="toChange.length > 0"
              variant="outline"
              size="xs"
              class="shrink-0"
              :loading="changing"
              data-test="invite-members-dialog-change-roles"
              @click="askChange"
            >
              {{
                members.length === 1
                  ? t("user.memberChangeTo", { role: chosenLabel })
                  : t(
                      "user.memberChangeRoles",
                      { count: toChange.length, role: chosenLabel },
                      toChange.length,
                    )
              }}
            </OButton>
          </div>
          <ul
            v-if="members.length > 1 && listOpen"
            class="flex max-h-48 flex-col overflow-y-auto"
            data-test="invite-members-dialog-member-list"
          >
            <li
              v-for="member in members"
              :key="member.email"
              class="border-border-subtle flex items-center justify-between gap-3 border-t py-1.5"
              :data-test="`invite-members-dialog-member-${member.email}`"
            >
              <span class="text-text-body min-w-0 truncate">{{ member.email }}</span>
              <span class="text-text-secondary shrink-0 text-xs">{{ memberRow(member) }}</span>
            </li>
          </ul>
        </div>
        <div
          v-if="notInvited.length > 0"
          class="rounded-default border-border-default bg-surface-subtle flex flex-col gap-2 border p-3 text-sm"
          role="status"
          data-test="invite-members-dialog-not-invited-note"
        >
          <div class="flex items-start gap-2">
            <OIcon name="warning" size="sm" class="text-status-warning-text mt-0.5 shrink-0" />
            <span
              class="text-text-body min-w-0 flex-1"
              data-test="invite-members-dialog-not-invited-line-header"
            >
              {{ t("user.notInvitedHeader", { count: notInvited.length }, notInvited.length) }}
            </span>
          </div>
          <ul
            class="flex max-h-48 flex-col overflow-y-auto"
            data-test="invite-members-dialog-not-invited-list"
          >
            <li
              v-for="(line, i) in notInvitedLines"
              :key="i"
              class="border-border-subtle text-text-body border-t py-1.5 break-words"
              :data-test="`invite-members-dialog-not-invited-line-${i}`"
            >
              {{ line.text }}
              <span
                v-if="line.why"
                class="text-text-secondary mt-0.5 block text-xs"
                :data-test="`invite-members-dialog-not-invited-why-${i}`"
                >{{ line.why }}</span
              >
            </li>
          </ul>
        </div>
      </div>
      <div class="flex flex-col gap-1">
        <OFormSelect
          name="role"
          :label="t('user.role')"
          :options="roleOptions"
          required
          data-test="invite-members-dialog-role-select"
        />
        <!-- The line is held whenever a domain joins this org, so typing never moves the footer. -->
        <span
          v-if="joiningDomains.length > 0"
          class="text-text-secondary min-h-4 text-xs"
          data-test="invite-members-dialog-role-hint"
        >
          {{ roleHint }}
        </span>
      </div>
    </OForm>
    <div v-else class="flex justify-center py-6" data-test="invite-members-dialog-loading">
      <OSpinner size="md" />
    </div>
  </ODialog>

  <ODialog
    data-test="invite-members-dialog-change-confirm"
    v-model:open="confirmOpen"
    size="xs"
    :title="
      t('user.memberConfirmTitle', { count: toChange.length, role: chosenLabel }, toChange.length)
    "
    :secondary-button-label="t('user.cancel')"
    :primary-button-label="
      t('user.memberConfirmButton', { count: toChange.length }, toChange.length)
    "
    @click:secondary="confirmOpen = false"
    @click:primary="changeRoles"
  >
    <div class="flex flex-col gap-2 text-sm">
      <p>{{ t("user.memberConfirmBody", { org: orgName, role: chosenLabel }) }}</p>
      <ul class="flex flex-col">
        <li
          v-for="member in toChange"
          :key="member.email"
          class="flex items-center justify-between gap-3 py-0.5"
        >
          <span class="min-w-0 truncate">{{ member.email }}</span>
          <span class="text-text-secondary shrink-0 text-xs">{{ memberRow(member) }}</span>
        </li>
      </ul>
      <p v-if="unchanged.length > 0" class="text-text-secondary">
        {{
          t(
            "user.memberConfirmUnchanged",
            { names: listText(unchanged.map((m) => m.email)), role: chosenLabel },
            unchanged.length,
          )
        }}
      </p>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";
import { useQuery } from "@tanstack/vue-query";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import type { OFormExposed } from "@/lib/forms/Form/OForm.types";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import type { SelectOption } from "@/lib/forms/Select/OSelect.types";
import { toast } from "@/lib/feedback/Toast/useToast";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import organizationsService from "@/services/organizations";
import analytics from "@/services/product_analytics";
import { assignableRolesQuery } from "@/services/users.queries";
import { shortList } from "@/utils/shortList";
import {
  makeMemberInvitationSchema,
  memberInvitationDefaults,
  pickDefaultInviteRole,
  splitInviteEmails,
  type MemberInvitationForm,
} from "./MemberInvitation.schema";

interface InviteeResult {
  email: string;
  status: "invited" | "member" | "not_invited";
  current_role?: string;
  /** Why the server sent no invite, as a code; only for `not_invited`. */
  reason_code?: NotInvitedCode;
  /** The free-org limit the invitee is at; only for `free_org_limit`. */
  free_org_limit?: number;
}

type NotInvitedCode = "domain_not_allowed" | "invalid_email" | "free_org_limit";

interface NotInvitedRow {
  email: string;
  code?: NotInvitedCode;
  limit?: number;
}

interface Member {
  email: string;
  role: string;
  changed: boolean;
}

const props = withDefaults(
  defineProps<{
    open: boolean;
    /** Prefills the email field each time the dialog opens. */
    initialEmail?: string;
  }>(),
  { initialEmail: "" },
);

const emit = defineEmits<{
  (_e: "update:open", _value: boolean): void;
  (_e: "inviteSent"): void;
}>();

const FORM_ID = "invite-members-form";

const store = useStore();
const { t, locale } = useI18nTyped();

const schema = makeMemberInvitationSchema(t);
const formRef = ref<OFormExposed | null>(null);

// Same cache entry the users list already warmed, so the dialog normally opens without a spinner.
const rolesQuery = useQuery(() =>
  assignableRolesQuery(store.state.selectedOrganization.identifier),
);
const roleOptions = computed<SelectOption[]>(() =>
  Array.isArray(rolesQuery.data.value) ? rolesQuery.data.value : [],
);
const rolesSettled = computed(() => !rolesQuery.isPending.value);

const defaults = computed(() =>
  memberInvitationDefaults(props.initialEmail, pickDefaultInviteRole(roleOptions.value)),
);

const typed = ref(props.initialEmail);
const members = ref<Member[]>([]);
const sentAny = ref(false);
const notInvited = ref<NotInvitedRow[]>([]);
const chosenRole = ref("");
const listOpen = ref(false);
const confirmOpen = ref(false);
const changing = ref(false);

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    members.value = [];
    notInvited.value = [];
    sentAny.value = false;
    listOpen.value = false;
    typed.value = props.initialEmail;
  },
);

// The field lives in OForm's own form, so its value is read through the form's store.
watch(formRef, (instance, _old, onCleanup) => {
  const form = instance?.form;
  if (!form) return;
  const read = () => {
    typed.value = String(form.state.values.email ?? "");
  };
  read();
  const subscription = form.store.subscribe(read);
  onCleanup(() =>
    typeof subscription === "function" ? subscription() : subscription.unsubscribe(),
  );
});

const orgName = computed(
  () =>
    store.state.selectedOrganization.label ||
    store.state.selectedOrganization.name ||
    store.state.selectedOrganization.identifier,
);

const roleLabel = (value: string): string => {
  const option = roleOptions.value.find((o) => String(o.value) === value);
  if (option?.label) return String(option.label);
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
};
const chosenLabel = computed(() => roleLabel(chosenRole.value));

const listText = (items: string[]) =>
  new Intl.ListFormat(locale.value, { type: "conjunction" }).format(items);

const NOT_INVITED_SHOWN = 3;

// One line per reason, naming its invitees, so a batch of many reads as a few lines.
// The free-org line states the rule once, never the invitee's own count.
const notInvitedLines = computed<{ text: I18nText; why?: I18nText }[]>(() => {
  const groups = new Map<string, { row: NotInvitedRow; emails: string[] }>();
  for (const row of notInvited.value) {
    const key = `${row.code ?? ""}:${row.limit ?? ""}`;
    const group = groups.get(key) ?? { row, emails: [] };
    group.emails.push(row.email);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ row, emails }) => {
    const more = (count: number) => String(t("user.notInvitedMore", { count }));
    const names = shortList(emails, NOT_INVITED_SHOWN, locale.value, more);
    if (row.code === "free_org_limit") {
      const limit = row.limit ?? 0;
      const why = limit > 0 ? t("user.notInvitedFreeOrgLimitWhy", { limit }, limit) : undefined;
      return { text: t("user.notInvitedFreeOrgLimit", { limit, emails: names }, limit), why };
    }
    if (row.code === "domain_not_allowed") {
      const domains = new Set(emails.map((e) => e.split("@")[1]?.toLowerCase() ?? "")).size;
      return { text: t("user.notInvitedDomain", { emails: names }, domains) };
    }
    if (row.code === "invalid_email") {
      return { text: t("user.notInvitedInvalid", { emails: names }, emails.length) };
    }
    return { text: t("user.notInvitedOther", { emails: names }) };
  });
});

// Domains whose sign-ins join this org on their own, by its own mapping or one a billing group's
// owner made for it; an invite's role beats their default role.
const joiningDomains = computed<string[]>(() => {
  const settings = store.state.organizationData?.organizationSettings;
  const mappings: { domain: string; org_id: string }[] = settings?.domain_org_mappings ?? [];
  const org = store.state.selectedOrganization.identifier;
  const own = mappings.filter((m) => m.org_id === org).map((m) => m.domain);
  const others: string[] = settings?.joining_domains ?? [];
  return [...new Set([...own, ...others].map((d) => d.toLowerCase()))];
});
const roleHint = computed<I18nText | string>(() => {
  const asked = new Set(
    splitInviteEmails(typed.value).map((e) => e.split("@")[1]?.toLowerCase() ?? ""),
  );
  const hit = joiningDomains.value.filter((d) => asked.has(d));
  if (hit.length === 0) return "";
  const domains = new Intl.ListFormat(locale.value, { type: "disjunction" }).format(hit);
  return t("user.inviteRoleDomainHint", { domains });
});

const toChange = computed(() =>
  members.value.filter((m) => !m.changed && m.role !== chosenRole.value),
);
const unchanged = computed(() =>
  members.value.filter((m) => !m.changed && m.role === chosenRole.value),
);

const memberNote = computed<I18nText>(() => {
  const list = members.value;
  if (list.length === 1) {
    const [only] = list;
    const role = only.changed ? chosenRole.value : only.role;
    return t("user.memberNoteOne", { email: only.email, role: roleLabel(role) });
  }
  const count = list.length;
  if (list.some((m) => m.changed) && toChange.value.length === 0) {
    return t("user.memberAllChanged", { count, org: orgName.value, role: chosenLabel.value });
  }
  if (toChange.value.length === 0) {
    return t("user.memberNothingToChange", { count, org: orgName.value, role: chosenLabel.value });
  }
  return sentAny.value
    ? t("user.memberNoteMany", { count, org: orgName.value })
    : t("user.memberNoteManyNoneSent", { count, org: orgName.value });
});

function memberRow(member: Member): I18nText {
  if (member.changed) return t("user.memberNow", { role: chosenLabel.value });
  if (member.role === chosenRole.value) return t("user.memberAlready", { role: chosenLabel.value });
  return t("user.memberRoleChange", { from: roleLabel(member.role), to: chosenLabel.value });
}

function askChange() {
  if (members.value.length === 1) {
    changeRoles();
    return;
  }
  confirmOpen.value = true;
}

// One update per member through the role API the users list uses; only real changes are counted.
async function changeRoles() {
  confirmOpen.value = false;
  const targets = toChange.value;
  const org = store.state.selectedOrganization.identifier;
  changing.value = true;
  const outcomes = await Promise.allSettled(
    targets.map((member) =>
      organizationsService.update_member_role({ email: member.email, role: chosenRole.value }, org),
    ),
  );
  changing.value = false;
  let changed = 0;
  outcomes.forEach((outcome, i) => {
    if (outcome.status === "fulfilled" && outcome.value?.data?.error_members == null) {
      targets[i].changed = true;
      changed += 1;
    }
  });
  if (changed > 0) {
    toast({
      variant: "success",
      message: t("user.rolesChanged", { count: changed, role: chosenLabel.value }, changed),
      timeout: 5000,
    });
    emit("inviteSent");
  }
  if (changed < targets.length) {
    toast({ variant: "error", message: t("iam.user.errorUpdatingOrgMember"), timeout: 15000 });
  }
}

const onSubmit = async (value: MemberInvitationForm) => {
  const emailArray = Array.from(
    new Set(splitInviteEmails(value.email).map((email) => email.toLowerCase())),
  );

  try {
    const res = await organizationsService.add_members(
      { invites: emailArray, role: value.role },
      store.state.selectedOrganization.identifier,
    );
    const data = res.data;

    if (data.data.invalid_members != null) {
      toast({
        variant: "error",
        message: t("iam.memberInvitation.errorWhileInvitation", {
          members: data.data.invalid_members.toString(),
        }),
        timeout: 15000,
      });
    } else {
      showOutcome(data.data.invitees ?? [], emailArray.length, value.role);
    }
  } catch (error) {
    const err = error as { message?: string; response?: { data?: { message?: string } } };
    toast({
      variant: "error",
      message: raw(err?.response?.data?.message || err?.message),
      timeout: 5000,
    });
  }

  analytics.track("Button Click", {
    button: "Invite User",
    user_org: store.state.selectedOrganization.identifier,
    page: "Users",
  });
};

// Only what happened gets a toast; members stay in the field and the note until the dialog closes.
function showOutcome(results: InviteeResult[], asked: number, role: string) {
  const memberRows = results
    .filter((r) => r.status === "member")
    .map((r) => ({ email: r.email, role: r.current_role ?? "", changed: false }));
  const refusedRows = results
    .filter((r) => r.status === "not_invited")
    .map((r) => ({ email: r.email, code: r.reason_code, limit: r.free_org_limit }));
  const kept = memberRows.length + refusedRows.length;
  const invited = results.length > 0 ? results.length - kept : asked;
  if (invited > 0) {
    toast({
      variant: "success",
      message: t("user.invitesSent", { count: invited }, invited),
      timeout: 5000,
    });
    emit("inviteSent");
  }
  if (kept === 0) {
    emit("update:open", false);
    return;
  }
  members.value = memberRows;
  notInvited.value = refusedRows;
  sentAny.value = invited > 0;
  chosenRole.value = role;
  listOpen.value = memberRows.length <= 5 && memberRows.some((m) => m.role !== role);
  const left = [...memberRows, ...refusedRows].map((m) => m.email).join(", ");
  formRef.value?.form.setFieldValue("email", left);
  typed.value = left;
}
</script>
