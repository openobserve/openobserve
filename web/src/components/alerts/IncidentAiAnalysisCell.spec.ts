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
import type * as ConsentModule from "@/composables/usePaidOverageConsent";

const { toastMock, awsConfig, promptForConsent } = vi.hoisted(() => ({
  toastMock: vi.fn(),
  awsConfig: { isCloud: "false", isEnterprise: "true" },
  promptForConsent: vi.fn(),
}));

vi.mock("@/aws-exports", () => ({ default: awsConfig }));
vi.mock("@/composables/usePaidOverageConsent", async (importOriginal) => ({
  ...(await importOriginal<typeof ConsentModule>()),
  usePaidOverageConsent: () => ({ promptForConsent }),
}));
vi.mock("@/services/incidents", () => ({ default: { triggerRca: vi.fn() } }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: toastMock }));

import incidentsService, { type Incident } from "@/services/incidents";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";
import { aiCreditsNotice } from "@/utils/aiCredits";
import type { TranslateFn } from "@/types/i18n";
import IncidentAiAnalysisCell from "./IncidentAiAnalysisCell.vue";
import { rcaSummary } from "@/test/unit/fixtures/rcaThread";
import en from "@/locales/languages/en-US.json";

const triggerRca = vi.mocked(incidentsService.triggerRca);

const incident = {
  id: "inc-1",
  severity: "P2",
  rca: null,
  rca_off_reason: null,
} as unknown as Incident; // only the fields the cell reads

function mountCell() {
  return mount(IncidentAiAnalysisCell, {
    props: { incident, rcaEnabled: true, now: Date.now() },
    global: { plugins: [store] },
  });
}

describe("IncidentAiAnalysisCell (RR-33)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    awsConfig.isCloud = "false";
    store.state.selectedOrganization = {
      ...store.state.selectedOrganization,
      identifier: "default",
    };
  });

  describe(`${en.brand.autoInvestigate} off`, () => {
    const original = store.state.zoConfig;
    const mountOff = (aiAssistant: string) => {
      store.state.zoConfig = {
        ...original,
        features: { ai_assistant: aiAssistant },
        feature_names: { ai_assistant: "AI Assistant" },
      };
      return mount(IncidentAiAnalysisCell, {
        props: { incident, rcaEnabled: false, now: Date.now() },
        global: { plugins: [store, i18n] },
      });
    };

    afterEach(() => {
      store.state.zoConfig = original;
    });

    it("a license lock names the feature with a lock icon and no Analyze", () => {
      const wrapper = mountOff("locked");

      expect(wrapper.get('[data-test="incident-ai-analysis-label"]').text()).toBe(
        "Locked: needs AI Assistant",
      );
      expect(wrapper.find('[data-test="incident-ai-analysis-lock"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="incident-ai-analysis-analyze-btn"]').exists()).toBe(false);
    });

    it("AI switched off by the operator stays RCA disabled, with no lock", () => {
      const wrapper = mountOff("hidden");

      expect(wrapper.get('[data-test="incident-ai-analysis-label"]').text()).toBe(
        `${en.brand.autoInvestigate} disabled`,
      );
      expect(wrapper.find('[data-test="incident-ai-analysis-lock"]').exists()).toBe(false);
    });
  });

  it("Analyze sends one POST with reanalysis=true and emits started, not open", async () => {
    triggerRca.mockResolvedValue({ data: { message: "started", run_id: "run-1" } } as never);
    const wrapper = mountCell();

    await wrapper.get('[data-test="incident-ai-analysis-analyze-btn"]').trigger("click");
    await flushPromises();

    expect(triggerRca).toHaveBeenCalledTimes(1);
    expect(triggerRca).toHaveBeenCalledWith("default", "inc-1", {}, { signal: undefined });
    expect(wrapper.emitted("started")).toEqual([["run-1"]]);
    expect(wrapper.emitted("open")).toBeUndefined();
  });

  it("non-Cloud 412 shows the server message and leaves the button usable", async () => {
    triggerRca.mockRejectedValue({
      isAxiosError: true,
      response: { status: 412, data: { message: "Investigation is not configured for this org" } },
    });
    const wrapper = mountCell();
    const button = () => wrapper.get('[data-test="incident-ai-analysis-analyze-btn"]');

    await button().trigger("click");
    await flushPromises();

    expect(toastMock).toHaveBeenCalledWith({
      variant: "error",
      message: "Investigation is not configured for this org",
    });
    expect(wrapper.emitted("started")).toBeUndefined();
    expect(button().attributes("disabled")).toBeUndefined();

    await button().trigger("click");
    await flushPromises();
    expect(triggerRca).toHaveBeenCalledTimes(2);
  });

  it("a server error asks the list to refetch, since the run may exist; a network error does not", async () => {
    triggerRca.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 503, data: { message: "Agent unavailable" } },
    });
    const wrapper = mountCell();
    const button = () => wrapper.get('[data-test="incident-ai-analysis-analyze-btn"]');

    await button().trigger("click");
    await flushPromises();
    expect(toastMock).toHaveBeenCalledWith({ variant: "error", message: "Agent unavailable" });
    expect(wrapper.emitted("failed")).toHaveLength(1);

    triggerRca.mockRejectedValueOnce({ isAxiosError: true, message: "Network Error" });
    await button().trigger("click");
    await flushPromises();
    expect(wrapper.emitted("failed")).toHaveLength(1);
  });

  it("a 402 toasts the AI-credits notice instead of the raw server message", async () => {
    const body = { error_type: "ai_credits_exhausted", remedy: "subscribe", message: "raw" };
    triggerRca.mockRejectedValue({ isAxiosError: true, response: { status: 402, data: body } });
    const wrapper = mountCell();

    await wrapper.get('[data-test="incident-ai-analysis-analyze-btn"]').trigger("click");
    await flushPromises();

    expect(toastMock).toHaveBeenCalledWith({
      variant: "error",
      message: aiCreditsNotice(body, i18n.global.t as TranslateFn),
    });
    expect(wrapper.emitted("started")).toBeUndefined();
  });

  it("Cloud: declining paid usage tells the user and sends nothing more", async () => {
    awsConfig.isCloud = "true";
    triggerRca.mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 412,
        data: { error_type: "paid_overage_consent_required", consent: { feature: "ai_credits" } },
      },
    });
    promptForConsent.mockResolvedValue(false);
    const wrapper = mountCell();

    await wrapper.get('[data-test="incident-ai-analysis-analyze-btn"]').trigger("click");
    await flushPromises();

    expect(triggerRca).toHaveBeenCalledTimes(1);
    expect(toastMock).toHaveBeenCalledWith({
      variant: "info",
      message: i18n.global.t("paidUsage.declinedNotice"),
    });
  });

  it("a click on the cell opens the incident", async () => {
    const wrapper = mount(IncidentAiAnalysisCell, {
      props: {
        incident: { ...incident, rca_off_reason: "l0_off" } as Incident,
        rcaEnabled: false,
        now: Date.now(),
      },
      global: { plugins: [store] },
    });

    await wrapper.get('[data-test="incident-ai-analysis-cell"]').trigger("click");

    expect(wrapper.emitted("open")).toHaveLength(1);
    expect(wrapper.find('[data-test="incident-ai-analysis-hover-analyze-btn"]').exists()).toBe(
      false,
    );
  });

  it("a stored not-run reason shows the card's words, with Analyze one hover away", () => {
    const wrapper = mount(IncidentAiAnalysisCell, {
      props: {
        incident: { ...incident, rca_off_reason: "quota_exceeded" } as Incident,
        rcaEnabled: true,
        now: Date.now(),
      },
      global: { plugins: [store] },
    });
    const badge = wrapper.get('[data-test="incident-ai-analysis-label"]');
    expect(badge.text()).toContain("Not analyzed");
    expect(badge.attributes("data-tone")).toBe("warn");
    expect(wrapper.get('[data-test="incident-ai-analysis-detail"]').text()).toBe(
      "· The organization had reached its AI analysis limit.",
    );
    expect(wrapper.find('[data-test="incident-ai-analysis-hover-analyze-btn"]').exists()).toBe(
      true,
    );
    expect(wrapper.find('[data-test="incident-ai-analysis-analyze-btn"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain("quota_exceeded");
  });

  describe("the analysis beside the list", () => {
    const mountWith = (rca: Incident["rca"]) =>
      mount(IncidentAiAnalysisCell, {
        props: { incident: { ...incident, rca }, rcaEnabled: true, now: Date.now() },
        global: { plugins: [store, i18n] },
      });

    it.each(["running", "completed"] as const)(
      "a %s run offers its analysis in the panel, without opening the incident",
      async (state) => {
        const wrapper = mountWith(rcaSummary({ run_id: "run-7", state }));
        const button = wrapper.get('[data-test="incident-ai-analysis-panel-btn"]');

        expect(button.attributes("aria-label")).toBe("Open the analysis beside the list");
        await button.trigger("click");
        expect(wrapper.emitted("panel")).toHaveLength(1);
        expect(triggerRca).not.toHaveBeenCalled();
        expect(wrapper.emitted("open")).toBeUndefined();
      },
    );

    it("the chat icon is a keyboard-reachable button that says the panel is open", async () => {
      const wrapper = mountWith(rcaSummary({ run_id: "run-7", state: "completed" }));
      const button = wrapper.get('[data-test="incident-ai-analysis-panel-btn"]');

      expect(button.element.tagName).toBe("BUTTON");
      expect(button.attributes("tabindex")).not.toBe("-1");
      expect(button.attributes("data-incident-panel-btn")).toBe("inc-1");
      expect(button.attributes("aria-pressed")).toBe("false");

      await wrapper.setProps({ panelOpen: true });
      expect(button.attributes("aria-pressed")).toBe("true");
      expect(button.attributes("aria-label")).toBe("Close the analysis");
    });

    it("shows the cause in up to two lines with its confidence as bars and as words", async () => {
      const wrapper = mountWith(
        rcaSummary({
          state: "completed",
          outcome: "root_cause_identified",
          confidence: "medium",
          summary: { headline: "A new image uses more memory" },
        }),
      );
      const headline = wrapper.get('[data-test="incident-ai-analysis-headline"]');

      expect(headline.get(".line-clamp-2").text()).toBe("A new image uses more memory");
      expect(headline.get(".sr-only").text()).toBe("Root cause identified · Medium confidence");
      const bars = headline.get('[data-test="incident-ai-analysis-bars"]');
      expect(bars.findAll("span").map((bar) => bar.classes("opacity-25"))).toEqual([
        false,
        false,
        true,
      ]);

      await wrapper.get('[data-test="incident-ai-analysis-label"]').trigger("click");
      expect(wrapper.emitted("open")).toHaveLength(1);
      expect(wrapper.emitted("panel")).toBeUndefined();
    });

    it("keeps the earlier cause and says the re-run failed", () => {
      const wrapper = mountWith(
        rcaSummary({
          state: "failed",
          summary: {
            previous: {
              run_id: "run-1",
              outcome: "root_cause_identified",
              confidence: "high",
              ended_at: 0,
              headline: "A bad config map",
            },
          },
        }),
      );
      const headline = wrapper.get('[data-test="incident-ai-analysis-headline"]').text();

      expect(headline).toContain("A bad config map");
      expect(headline).toContain("re-run failed");
    });

    it("keeps the cell on one row: one chip carries the state and its detail, and the table's run-together tooltip stays off", () => {
      const wrapper = mountWith(
        rcaSummary({
          state: "failed",
          summary: {
            previous: {
              run_id: "run-1",
              outcome: "root_cause_identified",
              confidence: "high",
              ended_at: 0,
            },
          },
        }),
      );
      const cell = wrapper.get('[data-test="incident-ai-analysis-cell"]');
      const chip = wrapper.get('[data-test="incident-ai-analysis-label"]');

      expect(cell.classes()).toContain("flex-nowrap");
      expect(cell.classes()).not.toContain("flex-wrap");
      expect(cell.attributes()).toHaveProperty("data-o-tooltip-off");
      expect(chip.find('[data-test="incident-ai-analysis-detail"]').exists()).toBe(true);
      expect(chip.find('[data-test="incident-ai-analysis-rerun-note"]').exists()).toBe(true);
      expect(chip.text().replace(/\s+/g, " ")).toBe(
        "Root cause identified · High confidence · re-run failed",
      );
      expect(chip.get(".line-clamp-2").exists()).toBe(true);
    });

    it.each([
      [
        "completed",
        rcaSummary({ state: "completed", outcome: "root_cause_identified", confidence: "medium" }),
        "ok",
        "Root cause identified · Medium confidence",
      ],
      [
        "running",
        rcaSummary({ state: "running", summary: { stage_index: 4, stage_count: 7 } }),
        "muted",
        "Investigating · Stage 4/7",
      ],
      [
        "failed",
        rcaSummary({ state: "failed", summary: { detail: "Agent unavailable" } }),
        "err",
        "Failed · Agent unavailable",
      ],
      [
        "cancelled",
        rcaSummary({ state: "cancelled", summary: { steps: 3 } }),
        "err",
        "Cancelled · Cancelled after 2 checks",
      ],
    ] as const)("a %s run reads as one chip in its tone", (_state, rca, tone, text) => {
      const wrapper = mountWith(rca);
      const chip = wrapper.get('[data-test="incident-ai-analysis-label"]');

      expect(chip.attributes("data-tone")).toBe(tone);
      expect(chip.text().replace(/\s+/g, " ")).toBe(text);
      expect(wrapper.find('[data-test="incident-ai-analysis-spinner"]').exists()).toBe(
        _state === "running",
      );
    });

    describe("elapsed time of a stage-less run", () => {
      beforeEach(() => vi.useFakeTimers());
      afterEach(() => vi.useRealTimers());

      const runningRerun = (startedMsAgo: number) =>
        rcaSummary({
          state: "running",
          started_at: (Date.now() - startedMsAgo) * 1000,
          summary: {
            previous: { run_id: "run-1", outcome: null, confidence: null, ended_at: 0 },
          },
        });

      it("advances every second from the run's start, though the list clock is frozen", async () => {
        const wrapper = mount(IncidentAiAnalysisCell, {
          props: {
            incident: { ...incident, rca: runningRerun(5_000) },
            rcaEnabled: true,
            now: Date.now(),
          },
          global: { plugins: [store, i18n] },
        });
        const chip = () => wrapper.get('[data-test="incident-ai-analysis-label"]').text();

        expect(chip()).toContain("re-run · 5s");
        await vi.advanceTimersByTimeAsync(3_000);
        expect(chip()).toContain("re-run · 8s");
        wrapper.unmount();
      });
    });

    it("an incident with no run keeps Analyze and has no chat icon", () => {
      const wrapper = mountWith(null);

      expect(wrapper.find('[data-test="incident-ai-analysis-panel-btn"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="incident-ai-analysis-analyze-btn"]').exists()).toBe(true);
    });
  });
});
