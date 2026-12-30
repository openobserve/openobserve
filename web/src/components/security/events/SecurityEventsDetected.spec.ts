// Copyright 2026 OpenObserve Inc.

import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import SecurityEventsDetected, { type DetectedSummary } from "./SecurityEventsDetected.vue";

const summary: DetectedSummary = {
  label: "Sysmon process",
  product: "",
  classMix: "",
  objects: [],
  missing: "",
  confidence: 90,
  category: "",
  classUid: null,
  className: "",
  sigma: "windows/process_creation",
  evidence: "Image",
  isSecurity: true,
};

const rules = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    rule: {
      key: `rule-${i}`,
      id: `id-${i}`,
      title: `Rule ${i}`,
      description: null,
      level: "medium",
      techniques: [],
    },
    compiled: { runnable: true, where: "1=1", assumedAbsent: [] },
    count: null,
  })) as never[];

const mountPanel = (n: number) =>
  mount(SecurityEventsDetected, {
    props: {
      summary,
      rules: rules(n),
      counting: false,
      error: "",
      runnableCount: n,
      firingCount: 0,
      canCreate: false,
      showRules: true,
    },
    global: { plugins: [i18n] },
  });

const rows = (w: ReturnType<typeof mountPanel>) =>
  w.findAll('[data-test="security-events-rule-row"]').length;

describe("SecurityEventsDetected rules panel", () => {
  it("renders the first 50 rules and shows all of them on request", async () => {
    const w = mountPanel(120);
    const showAll = w.find('[data-test="security-events-rules-show-all"]');
    expect(showAll.text()).toBe("Show all 120 rules");
    expect(rows(w)).toBe(50);
    await showAll.trigger("click");
    expect(w.find('[data-test="security-events-rules-show-all"]').exists()).toBe(false);
    expect(rows(w)).toBe(120);
  });

  it("offers no show-all control when every rule fits", () => {
    const w = mountPanel(50);
    expect(w.find('[data-test="security-events-rules-show-all"]').exists()).toBe(false);
    expect(rows(w)).toBe(50);
  });
});
