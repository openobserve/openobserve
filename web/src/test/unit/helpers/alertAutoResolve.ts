// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { createMemoryHistory, createRouter, type Router } from "vue-router";
import type { AutoResolveRunRow, AutoResolveSummary } from "@/services/autoresolve";

/** The app's router loads every view; these components only push to three AutoResolve routes. */
export const makeAutoResolveRouter = (): Router => {
  const blank = { render: () => null };
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { name: "home", path: "/", component: blank },
      { name: "autoresolve", path: "/autoresolve", component: blank },
      { name: "autoresolveRun", path: "/autoresolve/runs/:id", component: blank },
      { name: "autoresolveSaved", path: "/autoresolve/saved/:id", component: blank },
      { name: "aiToolsets", path: "/ai-toolsets", component: blank },
    ],
  });
};

/** A summary in which the person may make changes through c1 (Cluster) and c2 (github). */
export const autoresolveSummary = (
  overrides: Partial<AutoResolveSummary> = {},
): AutoResolveSummary => ({
  connections: [
    { id: "c1", name: "Cluster", can_approve: true },
    { id: "c2", name: "github", can_approve: true },
  ],
  region: "local",
  triggers_fire_here: true,
  slack_approval_available: true,
  has_slack_channel: true,
  max_connections: 20,
  ...overrides,
});

const overlayStub = (name: string) => ({
  name,
  inheritAttrs: false,
  props: {
    open: { type: Boolean, default: false },
    title: { type: String, default: "" },
    subTitle: { type: String, default: "" },
    primaryButtonLabel: { type: String, default: "" },
    secondaryButtonLabel: { type: String, default: "" },
    primaryButtonDisabled: { type: Boolean, default: false },
    primaryButtonLoading: { type: Boolean, default: false },
  },
  emits: ["update:open", "click:primary", "click:secondary"],
  template: `
    <div v-if="open" :data-test="$attrs['data-test']">
      <h2 data-test="overlay-title">{{ title }}</h2>
      <p data-test="overlay-subtitle">{{ subTitle }}</p>
      <slot />
      <button
        v-if="secondaryButtonLabel"
        type="button"
        data-test="overlay-secondary"
        @click="$emit('click:secondary')"
      >{{ secondaryButtonLabel }}</button>
      <button
        v-if="primaryButtonLabel"
        type="button"
        data-test="overlay-primary"
        :disabled="primaryButtonDisabled || primaryButtonLoading"
        @click="$emit('click:primary')"
      >{{ primaryButtonLabel }}</button>
    </div>`,
});

/** In-place dialog and drawer: the real ones teleport and animate, which a spec of their content does not need. */
export const overlayStubs = { ODialog: overlayStub("ODialog"), ODrawer: overlayStub("ODrawer") };

/** A run that worked, as `GET /runs` lists it. */
export const autoresolveRunRow = (
  overrides: Partial<AutoResolveRunRow> = {},
): AutoResolveRunRow => ({
  id: "r-1",
  goal: "Restart the payments pods that are crash-looping",
  state: "worked",
  trigger: {
    kind: "alert",
    label: "Started by the alert Gateway 5xx",
    by: "the alert Gateway 5xx",
    alert_id: "a-5xx",
  },
  requester: "ana@example.com",
  connections: [{ id: "c1", name: "Cluster" }],
  created_at_us: 1_700_000_000_000_000,
  ended_at_us: 1_700_000_600_000_000,
  cant_fix: false,
  plans_refused: false,
  no_longer_needed: false,
  ...overrides,
});

/** A refused call, as axios rejects it: the body's `message` is the sentence the person reads. */
export const autoresolveRefusal = (status: number, message: string) => ({
  response: { status, data: { code: status, message } },
});
