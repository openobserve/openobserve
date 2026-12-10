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
  <div
    role="group"
    :aria-label="t(`${KEY}.label`)"
    class="@container text-start"
    data-test="enterprise-feature-illustration-oncall"
  >
    <div
      class="border-border-default bg-surface-base rounded-default grid grid-cols-1 overflow-hidden border @2xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]"
    >
      <div
        class="border-border-default flex min-w-0 flex-col gap-1 border-b p-2 @2xl:border-e @2xl:border-b-0"
      >
        <div class="text-text-secondary px-2 py-1 text-xs font-semibold">
          {{ t(`${KEY}.listTitle`) }}
        </div>
        <div role="group" :aria-label="t(`${KEY}.listTitle`)" class="flex flex-col gap-1">
          <OButton
            v-for="team in teams"
            :key="team.id"
            variant="row"
            block
            :aria-pressed="selectedId === team.id"
            class="rounded-default! h-auto! items-start! justify-start! border px-2! py-2! whitespace-normal!"
            :class="selectedId === team.id ? 'border-accent bg-accent/10' : 'border-transparent'"
            :data-test="`enterprise-feature-illustration-team-${team.id}`"
            @click="selectedId = team.id"
          >
            <span class="flex min-w-0 flex-1 flex-col gap-1 text-start">
              <span class="text-text-heading text-sm leading-tight font-semibold">
                {{ team.name }}
              </span>
              <span class="text-text-secondary text-xs">
                {{ t(`${KEY}.memberCount`, team.members.length) }}
              </span>
            </span>
          </OButton>
        </div>
      </div>

      <div
        class="flex min-h-80 min-w-0 flex-col gap-3 p-3"
        aria-live="polite"
        data-test="enterprise-feature-illustration-detail"
      >
        <h3 class="text-text-heading text-sm font-semibold">{{ selected.name }}</h3>

        <div role="group" class="flex flex-wrap gap-2" :aria-label="t(`${KEY}.tabsLabel`)">
          <OButton
            v-for="tab in TABS"
            :key="tab"
            variant="section-chip"
            size="sm"
            :aria-pressed="view === tab"
            :class="view === tab ? 'border-accent! text-accent!' : ''"
            :data-test="`enterprise-feature-illustration-tab-${tab}`"
            @click="view = tab"
          >
            {{ t(`${KEY}.tabs.${tab}`) }}
          </OButton>
        </div>

        <div
          role="region"
          :aria-label="t(`${KEY}.tabs.${view}`)"
          class="flex min-w-0 flex-col gap-2"
          :data-test="`enterprise-feature-illustration-panel-${view}`"
        >
          <template v-if="view === 'policy'">
            <p class="text-text-secondary text-xs">{{ t(`${KEY}.policyTitle`) }}</p>
            <div class="border-border-default rounded-default flex flex-col border">
              <div class="border-border-default flex items-center gap-2 border-b px-3 py-2">
                <OTag type="alertPriority" value="p1" size="sm" />
                <span class="inline-flex items-center gap-1.5">
                  <OIcon
                    v-for="channel in selected.channels"
                    :key="channel"
                    :name="CHANNEL_ICON[channel]"
                    size="sm"
                    class="text-text-secondary"
                    :label="t(`${KEY}.channel.${channel}`)"
                    :data-test="`enterprise-feature-illustration-channel-${channel}`"
                  />
                </span>
              </div>
              <ol class="flex flex-col px-3 py-1">
                <li
                  v-for="(rung, index) in selected.rungs"
                  :key="rung.after"
                  class="relative flex min-h-10 items-center gap-3 py-1.5"
                  :data-test="`enterprise-feature-illustration-rung-${index}`"
                >
                  <span
                    class="bg-border-default absolute start-3 bottom-0 w-0.5"
                    :class="index === 0 ? 'top-1/2' : 'top-0'"
                    aria-hidden="true"
                  />
                  <span
                    class="border-border-default bg-surface-base text-text-secondary relative flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-medium"
                    aria-hidden="true"
                  >
                    {{ index + 1 }}
                  </span>
                  <span class="text-text-secondary w-20 shrink-0 text-xs">
                    {{ rung.after === 0 ? t(`${KEY}.atOnce`) : t(`${KEY}.after`, rung.after) }}
                  </span>
                  <span class="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                    <template v-if="rung.wholeTeam">
                      <span class="text-text-body">{{ t(`${KEY}.wholeTeam`) }}</span>
                      <OAvatarGroup
                        :people="rung.people.map((p) => ({ value: p.email, name: p.name }))"
                        :max="3"
                      />
                    </template>
                    <span
                      v-for="person in rung.wholeTeam ? [] : rung.people"
                      :key="person.id"
                      class="flex min-w-0 items-center gap-1.5"
                    >
                      <OAvatar :value="person.email" :name="person.name" />
                      <span class="text-text-body truncate">{{ person.name }}</span>
                      <OTag v-if="rung.seat" variant="default-outline" size="sm">
                        {{ t(`${KEY}.seat.${rung.seat}`) }}
                      </OTag>
                    </span>
                    <OTag
                      v-if="rung.unreachable"
                      variant="error-soft"
                      size="sm"
                      :data-test="`enterprise-feature-illustration-rung-problem-${index}`"
                    >
                      {{
                        t(`${KEY}.unreachableCount`, {
                          count: rung.unreachable,
                          total: rung.people.length,
                        })
                      }}
                    </OTag>
                  </span>
                </li>
                <li class="relative flex min-h-10 items-center gap-3 py-1.5">
                  <span
                    class="bg-border-default absolute start-3 top-0 h-1/2 w-0.5"
                    aria-hidden="true"
                  />
                  <span
                    class="border-border-default bg-surface-base text-text-secondary relative flex size-6 shrink-0 items-center justify-center rounded-full border"
                    aria-hidden="true"
                  >
                    <OIcon name="stop-circle" size="sm" />
                  </span>
                  <span class="text-text-secondary w-20 shrink-0 text-xs">
                    {{ t(`${KEY}.then`) }}
                  </span>
                  <span class="text-text-secondary text-sm">{{ t(`${KEY}.endsLine`) }}</span>
                </li>
              </ol>
            </div>
          </template>

          <template v-else>
            <div
              class="text-text-secondary border-border-default grid grid-cols-[minmax(0,1fr)_auto] gap-2 border-b px-2 pb-1 text-xs font-semibold"
              aria-hidden="true"
            >
              <span>{{ t(`${KEY}.personColumn`) }}</span>
              <span class="w-32">{{ t(`${KEY}.reachColumn`) }}</span>
            </div>
            <ul class="flex flex-col" :aria-label="t(`${KEY}.tabs.members`)">
              <li
                v-for="person in selected.members"
                :key="person.id"
                class="border-border-default grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2 border-b px-2 py-1.5 last:border-b-0"
                :data-test="`enterprise-feature-illustration-person-${person.id}`"
              >
                <span class="flex min-w-0 flex-col gap-0.5">
                  <span class="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span class="text-text-heading text-sm font-medium">{{ person.name }}</span>
                    <OTag v-if="person.onCall" variant="success-soft" size="sm">
                      {{ t(`${KEY}.onCallNow`) }}
                    </OTag>
                    <OTag v-if="person.unreachable" variant="error-soft" size="sm">
                      {{ t(`${KEY}.unreachable`) }}
                    </OTag>
                  </span>
                  <span class="text-text-secondary truncate text-xs">{{ person.email }}</span>
                </span>
                <span class="flex w-32 flex-wrap items-center gap-1">
                  <span
                    v-for="chip in person.chips"
                    :key="chip.channel"
                    class="rounded-default flex size-6 shrink-0 items-center justify-center border"
                    :class="chip.tone"
                    :data-test="`enterprise-feature-illustration-chip-${person.id}-${chip.channel}`"
                  >
                    <OIcon :name="CHANNEL_ICON[chip.channel]" size="sm" :label="chip.label" />
                  </span>
                  <span
                    v-if="person.word"
                    class="text-text-secondary basis-full text-xs"
                    :data-test="`enterprise-feature-illustration-word-${person.id}`"
                  >
                    {{ person.word }}
                  </span>
                </span>
              </li>
            </ul>
          </template>
        </div>
      </div>
    </div>

    <p class="text-text-secondary mt-2 ps-1 text-xs">
      {{ t(`${KEY}.hintLine`) }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OAvatar from "@/lib/core/Avatar/OAvatar.vue";
import OAvatarGroup from "@/lib/core/Avatar/OAvatarGroup.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { useI18nTyped } from "@/types/i18n";
import type { IconName } from "@/lib/core/Icon/OIcon.types";

type TeamId = "platform" | "payments";
type PersonId = "mei" | "arjun" | "lena" | "omar" | "priya" | "diego" | "sam";
type Channel = "email" | "slack" | "sms" | "voice" | "webhook";
type PersonChannel = "email" | "slack" | "sms" | "voice";
type Readiness = "ok" | "unverified" | "notLinked" | "noPhone" | "unavailable";
type Seat = "primary" | "secondary";
type View = "policy" | "members";

interface RungData {
  after: number;
  seat?: Seat;
  who: readonly PersonId[];
  wholeTeam?: boolean;
}

interface TeamData {
  id: TeamId;
  channels: readonly Channel[];
  members: readonly PersonId[];
  rungs: readonly RungData[];
}

const KEY = "enterpriseFeature.lockedPage.illustration.oncall";
const TABS: readonly View[] = ["policy", "members"];
const PERSON_CHANNELS: readonly PersonChannel[] = ["email", "slack", "sms", "voice"];
const PHONE_CHANNELS: readonly PersonChannel[] = ["sms", "voice"];

const CHANNEL_ICON: Record<Channel, IconName> = {
  email: "mail",
  slack: "forum",
  sms: "chat",
  voice: "smartphone",
  webhook: "webhook",
};

const DELIVERS_TONE = "border-transparent bg-icon-chip-success-bg text-icon-chip-success-text";
const QUIET_TONE = "border-border-subtle border-dashed text-text-muted";
const FAILING_TONE = "border-transparent bg-icon-chip-error-bg text-icon-chip-error-text";

const PEOPLE: Record<
  PersonId,
  { email: string; onCall: boolean; reach: Record<PersonChannel, Readiness> }
> = {
  mei: {
    email: "mei.tanaka@example.com",
    onCall: true,
    reach: { email: "ok", slack: "ok", sms: "ok", voice: "ok" },
  },
  arjun: {
    email: "arjun.rao@example.com",
    onCall: false,
    reach: { email: "ok", slack: "notLinked", sms: "ok", voice: "ok" },
  },
  lena: {
    email: "lena.fischer@example.com",
    onCall: false,
    reach: { email: "ok", slack: "ok", sms: "noPhone", voice: "noPhone" },
  },
  omar: {
    email: "omar.haddad@example.com",
    onCall: false,
    reach: { email: "ok", slack: "ok", sms: "ok", voice: "ok" },
  },
  priya: {
    email: "priya.nair@example.com",
    onCall: true,
    reach: { email: "ok", slack: "ok", sms: "ok", voice: "ok" },
  },
  diego: {
    email: "diego.alvarez@example.com",
    onCall: false,
    reach: { email: "ok", slack: "notLinked", sms: "unverified", voice: "unverified" },
  },
  sam: {
    email: "sam.okafor@example.com",
    onCall: false,
    reach: { email: "unavailable", slack: "unavailable", sms: "noPhone", voice: "noPhone" },
  },
};

const TEAMS: readonly TeamData[] = [
  {
    id: "platform",
    channels: ["email", "sms", "voice", "webhook"],
    members: ["mei", "arjun", "lena", "omar"],
    rungs: [
      { after: 0, seat: "primary", who: ["mei"] },
      { after: 5, seat: "secondary", who: ["arjun"] },
      { after: 15, who: ["mei", "arjun", "lena", "omar"], wholeTeam: true },
    ],
  },
  {
    id: "payments",
    channels: ["email", "sms", "voice"],
    members: ["priya", "diego", "sam"],
    rungs: [
      { after: 0, seat: "primary", who: ["priya"] },
      { after: 10, seat: "secondary", who: ["diego"] },
      { after: 20, who: ["priya", "diego", "sam"], wholeTeam: true },
    ],
  },
];

const { t } = useI18nTyped();

const selectedId = ref<TeamId>("platform");
const view = ref<View>("policy");

const lands = (id: PersonId) => PERSON_CHANNELS.some((c) => PEOPLE[id].reach[c] === "ok");

function personRow(id: PersonId) {
  const data = PEOPLE[id];
  const reaches = data.reach;
  const unreachable = !lands(id);
  const chips = PERSON_CHANNELS.map((channel) => {
    const state = reaches[channel];
    const channelName = t(`${KEY}.channel.${channel}`);
    const reason = state === "ok" ? t(`${KEY}.delivers`) : t(`${KEY}.blocked.${state}`);
    return {
      channel,
      label: t(`${KEY}.chipLabel`, { channel: channelName, reason }),
      tone: state === "ok" ? DELIVERS_TONE : unreachable ? FAILING_TONE : QUIET_TONE,
    };
  });
  let word = "";
  if (reaches.email !== "ok") word = t(`${KEY}.word.emailWontArrive`);
  else if (PHONE_CHANNELS.some((c) => reaches[c] === "unverified")) {
    word = t(`${KEY}.word.notVerified`);
  } else if (PHONE_CHANNELS.some((c) => reaches[c] === "noPhone")) {
    word = t(`${KEY}.word.noPhone`);
  }
  return {
    id,
    name: t(`${KEY}.person.${id}`),
    email: data.email,
    onCall: data.onCall,
    unreachable,
    chips,
    word,
  };
}

const teams = computed(() => TEAMS.map((team) => ({ ...team, name: t(`${KEY}.team.${team.id}`) })));

const selected = computed(() => {
  const team = teams.value.find((x) => x.id === selectedId.value) ?? teams.value[0]!;
  const members = team.members.map(personRow);
  const rungs = team.rungs.map((rung) => {
    const people = rung.who.map(personRow);
    return {
      after: rung.after,
      seat: rung.seat,
      wholeTeam: rung.wholeTeam === true,
      people,
      unreachable: people.length > 1 ? people.filter((p) => p.unreachable).length : 0,
    };
  });
  return { ...team, members, rungs };
});
</script>
