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

import { describe, expect, it, beforeEach } from "vitest";
import { markFullConfigLoaded } from "@/composables/useFullConfigLoad";
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import en from "@/locales/languages/en-US.json";
import router from "@/test/unit/helpers/router";
import store from "@/test/unit/helpers/store";
import AutoResolveOutcome from "./AutoResolveOutcome.vue";
import AutoResolveUnreachableNext from "./AutoResolveUnreachableNext.vue";

if (!router.hasRoute("autoresolve")) {
  router.addRoute({ name: "autoresolve", path: "/autoresolve", component: { render: () => null } });
}

beforeEach(() => markFullConfigLoaded("default"));

describe("AutoResolveOutcome", () => {
  it("leads with the MCP that did not answer, keeps the agent's words as detail, and offers next steps", () => {
    const said = "The fqa-hang MCP did not answer when the investigation started.";
    const w = mount(AutoResolveOutcome, {
      props: {
        outcome: {
          verdict: "no_change",
          system_summary: "None of this run's MCPs can do this, so nothing was changed.",
          explanation: "MCP tools unavailable: session has no credentials",
          error: said,
          mcp_unreachable: true,
        },
        endedAtUs: null,
        error: said,
        cantFix: true,
      },
      global: { plugins: [i18n, store, router] },
    });

    expect(w.find('[data-test="autoresolve-outcome-summary"]').text()).toBe(said);
    expect(w.text()).not.toContain("None of this run's MCPs can do this");
    expect(w.find('[data-test="autoresolve-outcome-explanation"]').text()).toContain(
      "MCP tools unavailable",
    );
    expect(w.find('[data-test="autoresolve-outcome-error"]').exists()).toBe(false);
    w.unmount();
  });

  it("leads with the MCP whose calls all failed and still shows the run's own error", () => {
    const note = "Every call to the deepwiki MCP failed.";
    const w = mount(AutoResolveOutcome, {
      props: {
        outcome: {
          verdict: "no_change",
          prior_verdict: null,
          system_summary: "Nothing was changed.",
          explanation: null,
          error: "The check could not finish.",
          mcp_unreachable: true,
          mcp_unreachable_note: note,
        },
        endedAtUs: null,
        error: "The check could not finish.",
      },
      global: { plugins: [i18n, store, router] },
    });

    expect(w.find('[data-test="autoresolve-outcome-summary"]').text()).toBe(note);
    expect(w.find('[data-test="autoresolve-outcome-error"]').text()).toContain(
      "The check could not finish.",
    );
    w.unmount();
  });

  it("the next steps link to AI Toolsets and to a new run with the same goal", () => {
    store.state.zoConfig.is_org_admin = true;
    const w = mount(AutoResolveUnreachableNext, {
      props: { goal: "checkout-api keeps restarting" },
      global: { plugins: [i18n, store, router] },
    });

    const check = w.get('[data-test="autoresolve-unreachable-check-toolsets"]');
    expect(check.text()).toBe(`Check the MCP in ${en.brand.autobot} Integrations`);
    expect(check.attributes("href")).toContain("ai_toolsets");
    const again = w.get('[data-test="autoresolve-unreachable-start-new"]');
    expect(again.text()).toBe("Start a new run");
    expect(again.attributes("href")).toContain("goal=checkout-api");
    w.unmount();
    delete store.state.zoConfig.is_org_admin;
  });

  it("offers a member only the new run, since AI Toolsets is admin only", () => {
    store.state.zoConfig.is_org_admin = false;
    const w = mount(AutoResolveUnreachableNext, {
      props: { goal: "checkout-api keeps restarting" },
      global: { plugins: [i18n, store, router] },
    });
    expect(w.find('[data-test="autoresolve-unreachable-check-toolsets"]').exists()).toBe(false);
    expect(w.find('[data-test="autoresolve-unreachable-start-new"]').exists()).toBe(true);
    w.unmount();
    delete store.state.zoConfig.is_org_admin;
  });

  it("renders the explanation's markdown, sanitized, and the run's error apart from it, in red", () => {
    const explanation =
      "<img src=https://x.test/p.png onerror=alert(1)> **b** and `idx`\n<script>alert(2)</script>";
    const w = mount(AutoResolveOutcome, {
      props: {
        outcome: { verdict: "worked", system_summary: "Step 1 done.", explanation },
        endedAtUs: null,
        error: "The check query timed out.",
      },
      global: { plugins: [i18n] },
    });

    const shown = w.find('[data-test="autoresolve-outcome-explanation"]');
    expect(shown.find("img, script").exists()).toBe(false);
    expect(shown.html()).not.toContain("onerror");
    expect(shown.find("strong").text()).toBe("b");
    expect(shown.find("code").text()).toBe("idx");
    const error = w.find('[data-test="autoresolve-outcome-error"]');
    expect(error.attributes("role")).toBe("alert");
    expect(error.text()).toContain("The check query timed out.");
    w.unmount();
  });

  it("leaves the explanation to the missing-connection card when that card says it", () => {
    const w = mount(AutoResolveOutcome, {
      props: {
        outcome: {
          verdict: "no_change",
          system_summary: "No approved steps ran.",
          explanation: "needs postgres: end session 4211",
        },
        endedAtUs: null,
        hideExplanation: true,
      },
      global: { plugins: [i18n] },
    });

    expect(w.find('[data-test="autoresolve-outcome-explanation"]').exists()).toBe(false);
    expect(w.find('[data-test="autoresolve-outcome-summary"]').text()).toBe(
      "No approved steps ran.",
    );
    w.unmount();
  });

  it.each([
    ["no MCP could fix", { cantFix: true }, "autoresolve.state.cantFix", "warning"],
    ["no longer needed", { notNeeded: true }, "autoresolve.state.notNeeded", "neutral"],
    [
      "whose plans were refused",
      { plansRefused: true },
      "autoresolve.state.plansRefused",
      "warning",
    ],
  ] as const)("names a run %s as its own end, ended not checked", (_case, end, label, tone) => {
    const w = mount(AutoResolveOutcome, {
      props: {
        outcome: {
          verdict: "no_change",
          system_summary: "No approved steps ran.",
          explanation: null,
        },
        endedAtUs: Date.now() * 1000,
        ...end,
      },
      global: { plugins: [i18n] },
    });

    expect(w.find("h2").text()).toBe(i18n.global.t(label));
    expect(w.find('[data-test="autoresolve-outcome"]').attributes("data-tone")).toBe(tone);
    expect(w.find('[data-test="autoresolve-outcome-at"]').text()).toMatch(/^Ended at /);
    w.unmount();
  });

  it("says why the plans were refused and the cause found, not that no MCP can fix it", () => {
    const w = mount(AutoResolveOutcome, {
      props: {
        outcome: {
          verdict: "no_change",
          system_summary: "The agent's plans did not pass OpenObserve's checks.",
          explanation:
            "The agent could not make a plan. Its plans did not pass OpenObserve's checks.",
        },
        endedAtUs: null,
        plansRefused: true,
        cause: "checkout-api is OOMKilled: peak 310 MB vs a 256 MB limit.",
        error: "Step 1 uses a tool this run does not have.",
      },
      global: { plugins: [i18n] },
    });

    expect(w.find("h2").text()).not.toBe(i18n.global.t("autoresolve.state.cantFix"));
    expect(w.find('[data-test="autoresolve-outcome-cause"]').text()).toContain("OOMKilled");
    expect(w.find('[data-test="autoresolve-outcome-error"]').text()).toContain(
      "Step 1 uses a tool this run does not have.",
    );
    expect(w.find('[data-test="autoresolve-outcome-explanation"]').exists()).toBe(false);
    w.unmount();
  });

  it.each([
    ["worked", null, "positive"],
    ["worked", "worse", "warning"],
    ["worse", "worse", "negative"],
  ] as const)("a %s outcome after a %s attempt reads %s", (verdict, prior_verdict, tone) => {
    const w = mount(AutoResolveOutcome, {
      props: {
        outcome: { verdict, prior_verdict, system_summary: "Done.", explanation: null },
        endedAtUs: null,
      },
      global: { plugins: [i18n] },
    });

    expect(w.find('[data-test="autoresolve-outcome"]').attributes("data-tone")).toBe(tone);
    w.unmount();
  });
});
