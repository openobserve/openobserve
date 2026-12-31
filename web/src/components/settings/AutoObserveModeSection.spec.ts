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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { queryClient } from "@/composables/query/queryClient";
import autoobserve, { type AutoObserveModeView } from "@/services/autoobserve";
import slack from "@/services/slack";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import AutoObserveModeSection from "./AutoObserveModeSection.vue";

vi.mock("@/services/autoobserve", () => ({
  default: {
    modeSettings: vi.fn(),
    setMode: vi.fn(),
    pauseChanges: vi.fn(),
    resumeChanges: vi.fn(),
  },
}));

vi.mock("@/services/slack", () => ({ default: { listInstallations: vi.fn() } }));

const get = vi.mocked(autoobserve.modeSettings);

const running: AutoObserveModeView = {
  mode: "auto",
  effective_mode: "auto",
  paused: null,
  mode_set_by: "bo@example.com",
  mode_set_by_name: "Bo Chen",
  mode_set_at: 1766400000000000,
  revision: 4,
  available: true,
  spans_regions: false,
  can_change_mode: true,
  can_pause: true,
  open_asks: 2,
  applying: 1,
};

// The section's mode radios live in the page's form, so the host gives it one.
const Host = defineComponent({
  setup() {
    const form = useOForm({ defaultValues: { aoMode: "auto" } });
    return () => h(OForm, { form }, () => h(AutoObserveModeSection));
  },
});

let unmount: (() => void) | null = null;
const sel = (name: string) => `[data-test="settings-autoobserve-mode-${name}"]`;

async function mountWith(view: Partial<AutoObserveModeView>, slackInstalled = false) {
  get.mockResolvedValue({ data: { ...running, ...view } } as never);
  store.state.zoConfig.slack_enabled = slackInstalled;
  vi.mocked(slack.listInstallations).mockResolvedValue({
    data: { installations: [{ status: "active" }], available: [] },
  } as never);
  const w = mount(Host, { attachTo: document.body, global: { plugins: [i18n, store] } });
  unmount = () => w.unmount();
  await flushPromises();
  return w;
}

const text = (name: string) => document.querySelector(sel(name))?.textContent?.trim() ?? null;
const radiosDisabled = () =>
  [...document.querySelectorAll(`${sel("options")} [role="radio"]`)].every((r) =>
    r.hasAttribute("disabled"),
  );
const pauseButton = () => document.querySelector<HTMLButtonElement>(sel("pause"));
const KEY = "settings.autoobserveMode";
const t = (key: string, named: Record<string, unknown> = {}, plural?: number) =>
  String(
    plural === undefined
      ? i18n.global.t(`${KEY}.${key}`, named)
      : i18n.global.t(`${KEY}.${key}`, named, plural),
  );

describe("AutoObserveModeSection", () => {
  beforeEach(() => {
    get.mockReset();
    queryClient.clear();
  });

  afterEach(() => {
    unmount?.();
    unmount = null;
    document.body.innerHTML = "";
  });

  it.each<{
    state: string;
    view: Partial<AutoObserveModeView>;
    slack?: boolean;
    check: () => void | Promise<void>;
  }>([
    {
      state: "Slack installed: the pause help names the Slack command",
      view: {},
      slack: true,
      check: () => {
        expect(text("slack-line")).toContain("/o2 autoobserve");
      },
    },
    {
      state: "paused from Slack: the banner names who and where, Resume replaces Pause",
      view: {
        effective_mode: "advise" as const,
        paused: {
          by: "ann@example.com",
          by_name: "Ann Lee",
          at: 1766498520000000,
          via: "slack" as const,
          reason: "Deploy freeze",
        },
      },
      check: () => {
        expect(text("paused")).toContain(t("pausedTitle"));
        expect(text("paused")).toContain("Ann Lee");
        expect(text("paused")).toContain("Slack");
        expect(text("paused-reason")).toBe(t("pausedReason", { reason: "Deploy freeze" }));
        expect(document.querySelector(sel("resume"))?.hasAttribute("disabled")).toBe(false);
        expect(pauseButton()).toBeNull();
        expect(text("set-by")).toContain(t("appliesOnResume"));
      },
    },
    {
      state: "no permission: modes and Pause are disabled, each with its reason",
      view: { can_change_mode: false, can_pause: false },
      check: () => {
        expect(radiosDisabled()).toBe(true);
        expect(text("no-mode-permission")).toBe(t("noPermissionMode"));
        expect(pauseButton()?.disabled).toBe(true);
        expect(text("no-pause-permission")).toBe(t("noPermissionPause"));
      },
    },
    {
      state: "deployment off: the note shows, modes are disabled, Pause works, no Slack line",
      view: { available: false },
      slack: true,
      check: () => {
        expect(text("engine-off")).toBe(t("engineOff"));
        expect(radiosDisabled()).toBe(true);
        expect(pauseButton()?.disabled).toBe(false);
        expect(document.querySelector(sel("no-mode-permission"))).toBeNull();
        expect(document.querySelector(sel("slack-line"))).toBeNull();
      },
    },
    ...[
      { open_asks: 0, applying: 0, lines: () => [t("pauseDialog.openAsks", { count: 0 }, 0)] },
      {
        open_asks: 1,
        applying: 1,
        lines: () => [
          t("pauseDialog.openAsks", { count: 1 }, 1),
          t("pauseDialog.applying", { count: 1 }, 1),
        ],
      },
      {
        open_asks: 2,
        applying: 3,
        lines: () => [
          t("pauseDialog.openAsks", { count: 2 }, 2),
          t("pauseDialog.applying", { count: 3 }, 3),
        ],
      },
      { open_asks: null, applying: null, lines: () => [t("pauseDialog.countsUnknown")] },
    ].map(({ open_asks, applying, lines }) => ({
      state: `pause confirm with ${open_asks} open and ${applying} applying`,
      view: { open_asks, applying },
      check: async () => {
        pauseButton()?.click();
        await flushPromises();
        expect(text("pause-count")?.replace(/\s+/g, " ")).toBe(lines().join(" "));
      },
    })),
  ])("$state", async ({ view, slack: slackInstalled, check }) => {
    await mountWith(view, slackInstalled);
    await check();
  });
});
