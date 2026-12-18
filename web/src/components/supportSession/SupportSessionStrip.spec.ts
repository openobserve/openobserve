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

import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, nextTick } from "vue";
import { createStore } from "vuex";
import i18n from "@/locales";
import { endSession } from "@/services/http";
import { supportSessionEnded } from "@/utils/supportSession";
import SupportSessionStrip from "./SupportSessionStrip.vue";
import SupportSessionEndedDialog from "./SupportSessionEndedDialog.vue";

vi.mock("@/services/http", () => ({ default: vi.fn(), endSession: vi.fn() }));

const START = Date.UTC(2026, 11, 17, 10, 50);
const MINUTE = 60_000;

const Shell = defineComponent({
  components: { SupportSessionStrip, SupportSessionEndedDialog },
  template: "<div><SupportSessionStrip /><SupportSessionEndedDialog /></div>",
});

let wrapper: VueWrapper | null = null;

const mountStrip = (support?: object) => {
  const store = createStore({
    state: { zoConfig: { meta_org: "_meta", support_session: support } },
  });
  wrapper = mount(Shell, {
    attachTo: document.body,
    global: { plugins: [i18n, store], stubs: { OTooltip: true } },
  });
  return wrapper;
};

const left = () => wrapper!.find('[data-test="support-session-strip-left"]');

describe("SupportSessionStrip", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    supportSessionEnded.value = false;
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    vi.useRealTimers();
  });

  it("is hidden outside a root session", () => {
    expect(mountStrip().find('[data-test="support-session-strip"]').exists()).toBe(false);
  });

  it("counts down and switches to minutes and seconds under 5 minutes", async () => {
    mountStrip({
      actor: "priya@example.com",
      reason: "Ticket 4821",
      expires_at: (START + 6 * MINUTE) * 1000,
    });
    expect(left().text()).toBe("6 m");
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(left().text()).toBe("5 m");
    expect(left().classes()).not.toContain("bg-button-warning");
    await vi.advanceTimersByTimeAsync(1000);
    expect(left().text()).toBe("4:59");
    expect(left().classes()).toContain("bg-button-warning");
  });

  it("opens the ended dialog when the countdown reaches zero", async () => {
    mountStrip({
      actor: "priya@example.com",
      reason: "Ticket 4821",
      expires_at: (START + 90_000) * 1000,
    });
    expect(document.body.textContent).not.toContain("Your support session has ended.");
    await vi.advanceTimersByTimeAsync(90_000);
    await nextTick();
    expect(document.body.textContent).toContain("Your support session has ended.");
    expect(wrapper!.text()).toContain("Support session ended");
  });

  it("signs out from the ended dialog so the sign-in returns to Support sessions", async () => {
    const replaceState = vi.spyOn(window.history, "replaceState");
    supportSessionEnded.value = true;
    mountStrip();
    await nextTick();
    (
      document.body.querySelector('[data-test="support-session-ended-sign-in"]') as HTMLElement
    ).click();
    expect(replaceState.mock.calls[0][2]).toMatch(
      /settings\/support_sessions\?org_identifier=_meta$/,
    );
    expect(endSession).toHaveBeenCalledTimes(1);
    replaceState.mockRestore();
  });
});
