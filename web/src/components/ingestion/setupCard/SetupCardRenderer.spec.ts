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

// Renderer-level tests for the two supplementary-section behaviours: the
// collapsed `extras.advanced` block, and the step-note jump links that open it.
// Driven by a synthetic content fixture so these stay independent of any one
// data source's copy.

import { describe, it, expect, vi, afterEach } from "vitest";
import { defineComponent, h, ref } from "vue";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import { createStore } from "vuex";
import { createRouter, createWebHistory } from "vue-router";
import SetupCardRenderer from "./SetupCardRenderer.vue";
import { iconRegistry } from "@/lib/core/Icon/OIcon.icons";
import { SETUP_STEPS_HOST } from "./stepsHost";
import { SETUP_CARD_ONBOARDING, type RichCardContent, type SetupCardPresets } from "./types";
import rendererSource from "./SetupCardRenderer.vue?raw";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OStep from "@/lib/navigation/Stepper/OStep.vue";
import OStepper from "@/lib/navigation/Stepper/OStepper.vue";
import linuxCard from "./content/linux";
import postgresCard from "./content/postgres";
import vmwareCard from "./content/vmware";
import kubernetesCard from "./content/kubernetes";
import otlpTracesCard from "./content/otlpTraces";
import OInput from "@/lib/forms/Input/OInput.vue";
import { gt } from "@/types/i18n";
import analytics from "@/services/product_analytics";

vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStreams: vi.fn() }),
}));

const nameListMock = vi.fn();
vi.mock("@/services/stream", () => ({
  default: { nameList: (...a: any[]) => nameListMock(...a) },
}));
vi.mock("@/services/search", () => ({ default: { search: vi.fn() } }));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

const store = createStore({
  state: {
    selectedOrganization: { identifier: "test-org" },
    userInfo: { email: "t@e.com" },
    organizationData: { organizationPasscode: "pc" },
    theme: "light",
  },
});
const router = createRouter({
  history: createWebHistory(),
  routes: [{ path: "/", component: { template: "<div/>" } }],
});
const SUBS = { url: "https://o2.example.com", org: "test-org", token: "tok" };

const CONTENT: RichCardContent = {
  provider: { id: "demo", name: "Demo", tagline: "A demo card.", logo: "", tone: "#000" },
  steps: [
    {
      id: "install",
      title: "Install",
      description: "Run it.",
      chip: { kind: "terminal", label: "Terminal" },
      completeOn: "copy",
      code: { lang: "bash", raw: "echo hi" },
      note: "Prefer the long way? Go to [Manual Setup](#advanced).",
    },
    {
      id: "verify",
      title: "Verify",
      description: "Check it.",
      completeOn: "detect",
      detectionAnchor: true,
    },
  ],
  detect: { streamType: "logs", streamName: "default", filter: "a IS NOT NULL" },
  extras: {
    advanced: {
      label: "Manual Setup",
      description: "The step-by-step path.",
      code: { lang: "bash", raw: "echo manual-path" },
    },
    troubleshooting: [{ q: "It broke", a: "Turn it off and on." }],
  },
};

const barStart = vi.fn();
const barProbeNow = vi.fn();
// The bar's own polling is covered by FirstEventStatus.spec; here it only reports into the card.
const FirstEventStatusStub = defineComponent({
  name: "FirstEventStatus",
  props: [
    "org",
    "signal",
    "targetStream",
    "match",
    "filter",
    "guideName",
    "docUrl",
    "sourceLabel",
    "clusterName",
    "offersPack",
  ],
  emits: ["detected", "copy-command", "state"],
  setup(_props, { expose }) {
    expose({ start: barStart, probeNow: barProbeNow });
    return () => h("div", { "data-test": "first-event-status-stub" });
  },
});

const mountCard = (content: RichCardContent = CONTENT) =>
  mount(SetupCardRenderer, {
    props: { content, subs: SUBS },
    global: { plugins: [store, router], stubs: { FirstEventStatus: FirstEventStatusStub } },
    attachTo: document.body,
  });

const bar = (wrapper: VueWrapper<any>) => wrapper.findComponent(FirstEventStatusStub);

describe("SetupCardRenderer — advanced section", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  it("renders the advanced accordion collapsed, as its own panel", () => {
    wrapper = mountCard();
    const acc = wrapper.find('[data-test="ai-advanced-accordion"]');
    expect(acc.exists()).toBe(true);
    expect(acc.text()).toContain("Manual Setup");
    // .acc-item carries the border/background so it reads as a real section
    // rather than stray text at the bottom of a long card.
    expect(acc.classes()).toContain("acc-item");
    // Collapsed → Radix leaves the body unmounted entirely.
    expect(wrapper.find('[data-test="ai-advanced-code"]').exists()).toBe(false);
  });

  it("uses icons registered in OIcon, never the material-font fallback", () => {
    // An unregistered name silently degrades to a ligature span, which renders
    // the raw word next to the label. Guard every accordion icon we pass.
    for (const name of ["settings", "layers", "help-outline", "delete-outline"]) {
      expect(name in iconRegistry).toBe(true);
    }
    wrapper = mountCard();
    const acc = wrapper.find('[data-test="ai-advanced-accordion"]');
    expect(acc.find("svg").exists()).toBe(true);
    expect(acc.find(".material-icons-outlined").exists()).toBe(false);
  });

  it("omits the accordion entirely when no advanced content is given", () => {
    wrapper = mountCard({ ...CONTENT, extras: { troubleshooting: [] } });
    expect(wrapper.find('[data-test="ai-advanced-accordion"]').exists()).toBe(false);
  });
});

describe("SetupCardRenderer — ingest token gating", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  const tokenContent: RichCardContent = {
    ...CONTENT,
    steps: [
      {
        ...CONTENT.steps[0],
        code: {
          lang: "bash",
          raw: "curl -H 'Authorization: Basic tok'",
          masked: "curl -H 'Authorization: Basic ••••'",
          dataTest: "token-block",
        },
      },
      {
        id: "plain",
        title: "Plain",
        completeOn: "copy",
        code: { lang: "bash", raw: "helm repo update", dataTest: "plain-block" },
      },
      CONTENT.steps[1],
    ],
  };

  const mountWithToken = (tokenState?: "ready" | "loading" | "unavailable") =>
    mount(SetupCardRenderer, {
      props: { content: tokenContent, subs: SUBS, tokenState },
      global: { plugins: [store, router], stubs: { FirstEventStatus: FirstEventStatusStub } },
      attachTo: document.body,
    });
  const has = (testId: string) => wrapper.find(`[data-test="${testId}"]`).exists();

  it("shows a skeleton for the token block while the token loads, and keeps tokenless blocks", () => {
    wrapper = mountWithToken("loading");
    expect(has("token-block-loading")).toBe(true);
    expect(has("token-block-copy-btn")).toBe(false);
    expect(has("plain-block-copy-btn")).toBe(true);
  });

  it("drops the token block when no token can be had, and keeps tokenless blocks", () => {
    wrapper = mountWithToken("unavailable");
    expect(has("token-block-loading")).toBe(false);
    expect(has("token-block-copy-btn")).toBe(false);
    expect(has("plain-block-copy-btn")).toBe(true);
  });

  it("renders the token block by default", () => {
    wrapper = mountWithToken();
    expect(has("token-block-loading")).toBe(false);
    expect(has("token-block-copy-btn")).toBe(true);
  });

  it.each([
    ["loading", false],
    ["unavailable", false],
    ["ready", true],
  ] as const)("download .env action with token state %s is shown: %s", (state, shown) => {
    const content: RichCardContent = {
      ...tokenContent,
      steps: [
        {
          id: "env",
          title: "Env",
          completeOn: "copy",
          code: { lang: "bash", raw: "KEY=1", downloadEnv: true, dataTest: "env-block" },
        },
        CONTENT.steps[1],
      ],
    };
    wrapper = mount(SetupCardRenderer, {
      props: { content, subs: SUBS, tokenState: state },
      global: { plugins: [store, router], stubs: { FirstEventStatus: FirstEventStatusStub } },
      attachTo: document.body,
    });
    expect(has("ai-code-env-btn")).toBe(shown);
  });
});

// Content builders (setupCard/content/*) store copy as i18n keys and the
// renderer resolves them; a consumer that forgets t() shows the user a key.
describe("SetupCardRenderer — key-as-data copy", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  const keyed: RichCardContent = {
    ...CONTENT,
    steps: [
      {
        id: "configure",
        titleKey: "ingestion.setupCard.configureCollectorTitle",
        descriptionKey: "ingestion.setupCard.configureCollectorDesc",
        completeOn: "copy",
        inputs: [
          { id: "host", labelKey: "ingestion.setupCard.jmxHostLabel", default: "localhost" },
        ],
        variants: [
          {
            id: "generic",
            labelKey: "ingestion.setupCard.jmxPortLabel",
            code: { lang: "bash", raw: "echo hi" },
          },
        ],
      },
      CONTENT.steps[1],
    ],
  };

  it("translates titleKey / descriptionKey / labelKey instead of printing the key", () => {
    wrapper = mountCard(keyed);
    const text = wrapper.text();
    expect(text).toContain("Configure the OpenTelemetry Collector");
    // inlineMd turns the `config.yaml` backticks into <code>, so match the prose.
    expect(text).toContain("set the host/port below");
    expect(text).toContain("JMX Host");
    expect(text).toContain("JMX Port");
    expect(text).not.toContain("ingestion.setupCard.");
  });
});

describe("SetupCardRenderer — uninstall section", () => {
  let wrapper: VueWrapper<any>;

  const withUninstall = (): RichCardContent => ({
    ...CONTENT,
    extras: {
      ...CONTENT.extras,
      uninstall: {
        label: "Uninstall the Agent",
        description: "Removes it.",
        code: { lang: "bash", raw: "sudo ./uninstall.sh" },
      },
    },
  });

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  it("renders the uninstall accordion collapsed, as its own panel", () => {
    wrapper = mountCard(withUninstall());
    const acc = wrapper.find('[data-test="ai-uninstall-accordion"]');
    expect(acc.exists()).toBe(true);
    expect(acc.text()).toContain("Uninstall the Agent");
    expect(acc.classes()).toContain("acc-item");
    // Collapsed → the destructive command is not sitting open on the page.
    expect(wrapper.find('[data-test="ai-uninstall-code"]').exists()).toBe(false);
  });

  it("renders it after troubleshooting, so it is the last section", () => {
    wrapper = mountCard(withUninstall());
    const order = wrapper
      .findAll(".acc-item")
      .map((el) => el.attributes("data-test") ?? el.text().slice(0, 20));
    expect(order.at(-1)).toBe("ai-uninstall-accordion");
  });

  it("omits the accordion when a card provides no uninstall path", () => {
    wrapper = mountCard();
    expect(wrapper.find('[data-test="ai-uninstall-accordion"]').exists()).toBe(false);
  });

  it("still renders the section wrapper when uninstall is the only extra", () => {
    // The .c-more guard has to know about uninstall, or the accordion is dropped.
    wrapper = mountCard({
      ...CONTENT,
      extras: {
        uninstall: {
          label: "Uninstall the Agent",
          code: { lang: "bash", raw: "sudo ./uninstall.sh" },
        },
      },
    });
    expect(wrapper.find('[data-test="ai-uninstall-accordion"]').exists()).toBe(true);
  });
});

describe("SetupCardRenderer — footer doc links", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  it("renders every docLink as a real anchor beside the primary doc", () => {
    wrapper = mountCard({
      ...CONTENT,
      docUrl: "https://example.com/main",
      docLinks: [
        { label: "Second Guide", url: "https://example.com/second" },
        { label: "Third Guide", url: "https://example.com/third" },
      ],
    });
    const hrefs = wrapper.findAll(".pv-foot a").map((a) => a.attributes("href"));
    expect(hrefs).toEqual([
      "https://example.com/main",
      "https://example.com/second",
      "https://example.com/third",
    ]);
    expect(wrapper.find('[data-test="ai-doc-link-second-guide"]').text()).toBe("Second Guide →");
  });

  it("renders only the primary link when there are no docLinks", () => {
    wrapper = mountCard({ ...CONTENT, docUrl: "https://example.com/main" });
    expect(wrapper.findAll(".pv-foot a")).toHaveLength(1);
  });

  it("refuses unsafe doc link hrefs", () => {
    wrapper = mountCard({
      ...CONTENT,
      docLinks: [{ label: "Evil", url: "javascript:alert(1)" }],
    });
    const evil = wrapper.find('[data-test="ai-doc-link-evil"]');
    expect(evil.attributes("href")).toBe("#");
  });
});

// T1.2 (design 4.2/§6): the one new emit + detect-gated action; existing cards listen to neither.
describe("SetupCardRenderer — first-event bar, detected emit & showOnDetect actions", () => {
  let wrapper: VueWrapper<any>;

  const hostContent = (): RichCardContent => ({
    ...CONTENT,
    steps: [
      CONTENT.steps[0],
      CONTENT.steps[1],
      {
        id: "dashboard",
        title: "Get your dashboard",
        description: "Opens after detection.",
        completeOn: "detect",
        action: {
          id: "view-host-dashboard",
          label: "View dashboard",
          showOnDetect: true,
        } as any,
      },
    ],
    detect: { streamType: "metrics", match: "keyword", streamName: "system_", filter: "" },
  });

  afterEach(() => {
    if (wrapper) wrapper.unmount();
    barStart.mockReset();
    barProbeNow.mockReset();
  });

  it("mounts the bar on the detection step in place of the Test button", () => {
    wrapper = mountCard();
    expect(bar(wrapper).exists()).toBe(true);
    expect(wrapper.find('[data-test="ai-c-test"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="ai-c-statusbar"]').exists()).toBe(false);
  });

  it("hands the bar the card's own detect stream and filter, so Test and the bar never disagree", () => {
    wrapper = mountCard();
    expect(bar(wrapper).props()).toMatchObject({
      org: "test-org",
      signal: "logs",
      targetStream: "default",
      filter: "a IS NOT NULL",
      guideName: "Demo",
    });
  });

  it("hands a keyword-matched card's name fragment and match mode to the bar", () => {
    wrapper = mountCard(hostContent());
    expect(bar(wrapper).props()).toMatchObject({
      signal: "metrics",
      targetStream: "system_",
      match: "keyword",
      filter: undefined,
    });
  });

  it("emits `detected` exactly once, with the count, when the bar reports data", async () => {
    wrapper = mountCard(hostContent());
    bar(wrapper).vm.$emit("detected", { count: 3 });
    await flushPromises();
    bar(wrapper).vm.$emit("detected", { count: 5 });
    await flushPromises();
    expect(wrapper.emitted("detected")).toEqual([[3]]);
  });

  it("tracks data_source_connected with the provider id, not its label, on connect", async () => {
    vi.mocked(analytics.track).mockClear();
    wrapper = mountCard(hostContent());
    bar(wrapper).vm.$emit("detected", { count: 3 });
    await flushPromises();
    expect(analytics.track).toHaveBeenCalledTimes(1);
    expect(analytics.track).toHaveBeenCalledWith("data_source_connected", {
      provider: "demo",
      stream_type: "metrics",
    });
  });

  it("emits the bar's first-event result as `received`", async () => {
    wrapper = mountCard(hostContent());
    const result = { streamName: "system_cpu_time", streamType: "metrics", count: 3 };
    bar(wrapper).vm.$emit("detected", result);
    await flushPromises();
    expect(wrapper.emitted("received")).toEqual([[result]]);
  });

  it("emits the bar's state as `state` on every change", async () => {
    wrapper = mountCard();
    bar(wrapper).vm.$emit("state", "idle");
    await flushPromises();
    bar(wrapper).vm.$emit("state", "rejected");
    await flushPromises();
    bar(wrapper).vm.$emit("state", "rejected");
    await flushPromises();
    expect(wrapper.emitted("state")).toEqual([["idle"], ["rejected"]]);
  });

  it("does not emit `detected` on a fresh mount (no transition happened)", async () => {
    wrapper = mountCard(hostContent());
    await flushPromises();
    expect(wrapper.emitted("detected")).toBeUndefined();
  });

  it("hides a showOnDetect action pre-connect and reveals it post-connect", async () => {
    wrapper = mountCard(hostContent());
    expect(wrapper.find('[data-test="ai-step-action-view-host-dashboard"]').exists()).toBe(false);
    bar(wrapper).vm.$emit("detected", { count: 3 });
    await flushPromises();
    expect(wrapper.find('[data-test="ai-step-action-view-host-dashboard"]').exists()).toBe(true);
  });

  it("keeps actions WITHOUT showOnDetect visible regardless of detection state", () => {
    // The ~30 existing cards must render identically (default false).
    const content: RichCardContent = {
      ...CONTENT,
      steps: [
        {
          ...CONTENT.steps[0],
          action: { id: "launch-console", label: "Launch" },
        },
        CONTENT.steps[1],
      ],
    };
    wrapper = mountCard(content);
    expect(wrapper.find('[data-test="ai-step-action-launch-console"]').exists()).toBe(true);
  });

  it("renders an action with a disabledReason disabled and emits nothing on click", async () => {
    const content: RichCardContent = {
      ...CONTENT,
      steps: [
        {
          ...CONTENT.steps[0],
          action: {
            id: "launch-console",
            label: "Launch",
            icon: "lock",
            disabled: true,
            disabledReason: "Locked" as never,
          },
        },
        CONTENT.steps[1],
      ],
    };
    wrapper = mountCard(content);
    const btn = wrapper
      .findAllComponents({ name: "OButton" })
      .find((b) => b.attributes("data-test") === "ai-step-action-launch-console")!;
    expect(btn.props("disabled")).toBe(true);
    await btn.trigger("click");
    expect(wrapper.emitted("step-action")).toBeUndefined();
  });

  it("shows the most-likely-fix box only once the bar has a diagnosis, and rechecks through the bar", async () => {
    const content: RichCardContent = {
      ...CONTENT,
      extras: { ...CONTENT.extras, fixSnippet: "import otel_first" },
    };
    wrapper = mountCard(content);
    expect(wrapper.find('[data-test="ai-fix-code"]').exists()).toBe(false);
    bar(wrapper).vm.$emit("state", "no-requests");
    await flushPromises();
    const fixCode = wrapper
      .findAllComponents(OCodeBlock)
      .find((block) => block.props("dataTest") === "ai-fix-code");
    expect(fixCode?.props("inset")).toBe(true);
    await wrapper.find('[data-test="ai-c-fix-recheck"]').trigger("click");
    expect(barProbeNow).toHaveBeenCalledTimes(1);
    bar(wrapper).vm.$emit("state", "received");
    await flushPromises();
    expect(wrapper.find('[data-test="ai-fix-code"]').exists()).toBe(false);
  });

  it("re-copies through the first step's own block when the bar asks for the command", async () => {
    wrapper = mountCard();
    const copyBtn = wrapper.find('[data-test="ingestion-setup-code-block-copy-btn"]');
    expect(copyBtn.exists()).toBe(true);
    const clicked = vi.fn();
    copyBtn.element.addEventListener("click", clicked);
    bar(wrapper).vm.$emit("copy-command");
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it("names the cluster or host only once the user typed one, never the input's default (B5)", async () => {
    const content: RichCardContent = {
      ...CONTENT,
      steps: [
        {
          ...CONTENT.steps[0],
          inputs: [{ id: "cluster", label: "Cluster", default: "acme-prod-eks" } as any],
        },
        CONTENT.steps[1],
      ],
    };
    wrapper = mountCard(content);
    expect(bar(wrapper).props("sourceLabel")).toBeUndefined();
    const input = wrapper.find('[data-test="ai-input-cluster"] input');
    await input.setValue("web-07");
    expect(bar(wrapper).props("sourceLabel")).toBe("web-07");
    await input.setValue("acme-prod-eks");
    expect(bar(wrapper).props("sourceLabel")).toBeUndefined();
  });

  it("passes out only a typed cluster name, never a host or the placeholder", async () => {
    const content: RichCardContent = {
      ...CONTENT,
      steps: [
        {
          ...CONTENT.steps[0],
          inputs: [{ id: "cluster", label: "Cluster", default: "cluster1" } as any],
        },
        CONTENT.steps[1],
      ],
    };
    wrapper = mountCard(content);
    expect(bar(wrapper).props("clusterName")).toBeUndefined();
    const input = wrapper.find('[data-test="ai-input-cluster"] input');
    await input.setValue(" staging-eu-1 ");
    expect(bar(wrapper).props("clusterName")).toBe("staging-eu-1");
    await input.setValue("cluster1");
    expect(bar(wrapper).props("clusterName")).toBeUndefined();
  });
});

describe("SetupCardRenderer — step-note jump links", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  it("renders [label](#advanced) as an anchor without leaking markdown", () => {
    wrapper = mountCard();
    const note = wrapper.find(".step-note");
    expect(note.text()).not.toContain("](#advanced)");
    expect(note.text()).not.toContain("[Manual Setup]");

    const link = wrapper.find("a.note-jump");
    expect(link.exists()).toBe(true);
    expect(link.text()).toBe("Manual Setup");
    expect(link.attributes("data-jump")).toBe("advanced");
  });

  it("opens and scrolls to the advanced section on click", async () => {
    wrapper = mountCard();
    const scrollSpy = vi.fn();
    (Element.prototype as any).scrollIntoView = scrollSpy;

    await wrapper.find("a.note-jump").trigger("click");
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();

    const code = wrapper.find('[data-test="ai-advanced-code"]');
    expect(code.exists()).toBe(true);
    expect(code.text()).toContain("echo manual-path");
    expect(scrollSpy).toHaveBeenCalled();
  });

  it("leaves ordinary notes untouched", () => {
    const plain: RichCardContent = {
      ...CONTENT,
      steps: [{ ...CONTENT.steps[0], note: "Just a plain note." }, CONTENT.steps[1]],
    };
    wrapper = mountCard(plain);
    expect(wrapper.find(".step-note").text()).toContain("Just a plain note.");
    expect(wrapper.find("a.note-jump").exists()).toBe(false);
  });

  it("does not turn arbitrary link targets into anchors", () => {
    // Only the fixed #advanced / #troubleshooting alternation is linkified, so
    // authored content cannot inject a URL through a note.
    const evil: RichCardContent = {
      ...CONTENT,
      steps: [
        {
          ...CONTENT.steps[0],
          note: "See [click me](javascript:alert(1)) and [x](#nope).",
        },
        CONTENT.steps[1],
      ],
    };
    wrapper = mountCard(evil);
    const html = wrapper.find(".step-note").html();
    // Neither target is linkified, so no anchor is produced at all...
    expect(wrapper.find("a.note-jump").exists()).toBe(false);
    expect(wrapper.find(".step-note a").exists()).toBe(false);
    // ...and the payload survives only as inert escaped text, never an href.
    expect(html).not.toContain('href="javascript:');
    expect(wrapper.find(".step-note").text()).toContain("javascript:alert(1)");
  });
});

describe("SetupCardRenderer — folded optional step", () => {
  let wrapper: VueWrapper<any>;
  const original = (Element.prototype as any).scrollIntoView;

  afterEach(() => {
    if (wrapper) wrapper.unmount();
    (Element.prototype as any).scrollIntoView = original;
  });

  // install → folded optional step → verify, so the fold sits between two main-path steps.
  const folded = (): RichCardContent => ({
    ...CONTENT,
    steps: [
      CONTENT.steps[0],
      {
        id: "extra",
        title: "Optional: extra",
        description: "Only if you want it.",
        chip: { kind: "editor", label: "Optional" },
        completeOn: "copy",
        collapsed: true,
        code: { lang: "bash", raw: "echo extra" },
      },
      CONTENT.steps[1],
    ],
  });
  const fold = () => wrapper.find('[data-test="ai-step-fold-extra"]');
  const codes = () => wrapper.findAllComponents(OCodeBlock).map((b) => b.props("code"));
  const activeStep = () => wrapper.findComponent(OStepper).props("modelValue");
  // OStep's wrapper element is the whole stepper, so name a step by its body.
  const body = (i: number) => wrapper.findAll(".step-content-pad")[i];
  const scrolledTo = (spy: ReturnType<typeof vi.fn>) => spy.mock.contexts[0] as Element;

  it("starts folded under its heading and opens from it", async () => {
    wrapper = mountCard(folded());
    expect(wrapper.findAllComponents(OStep)[1].props("title")).toBe("Optional: extra");
    // The description stays visible; everything below it sits in the fold.
    expect(body(1).find(".step-desc").text()).toBe("Only if you want it.");
    expect(body(1).find('[data-test="ai-step-fold-extra"]').exists()).toBe(true);
    expect(codes()).not.toContain("echo extra");

    await fold().find("button").trigger("click");
    await flushPromises();
    expect(codes()).toContain("echo extra");
  });

  it("does not hold up the auto-advance, the active step or the done state", async () => {
    wrapper = mountCard(folded());
    const scrollSpy = vi.fn();
    (Element.prototype as any).scrollIntoView = scrollSpy;
    expect(activeStep()).toBe(1);

    wrapper.findAllComponents(OCodeBlock)[0].vm.$emit("copy", { partial: false });
    await flushPromises();
    // Copying install skips the fold: the verify step is next, and it scrolls there.
    expect(activeStep()).toBe(3);
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrolledTo(scrollSpy)).toBe(body(2).element);

    // Data arriving finishes the card although the optional step was never opened.
    bar(wrapper).vm.$emit("detected", { count: 1 });
    await flushPromises();
    expect(activeStep()).toBe(0);
    expect(wrapper.findAllComponents(OStep)[1].props("done")).toBe(false);
  });

  it("leaves a card with no collapsed step unchanged", async () => {
    wrapper = mountCard();
    const scrollSpy = vi.fn();
    (Element.prototype as any).scrollIntoView = scrollSpy;
    expect(wrapper.find('[data-test^="ai-step-fold-"]').exists()).toBe(false);
    // The code block is still a direct child of the step body, with no wrapper.
    expect(
      wrapper.find('.step-content-pad > [data-test="ingestion-setup-code-block"]').exists(),
    ).toBe(true);

    wrapper.findAllComponents(OCodeBlock)[0].vm.$emit("copy", { partial: false });
    await flushPromises();
    expect(activeStep()).toBe(2);
    expect(scrolledTo(scrollSpy)).toBe(body(1).element);
  });
});

describe("SetupCardRenderer — product analytics", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  it("tracks snippet_copied with the current route and partial flag, and restarts the bar's fast cadence", () => {
    wrapper = mountCard();

    wrapper.findComponent(OCodeBlock).vm.$emit("copy", { partial: true });

    expect(analytics.track).toHaveBeenCalledWith("snippet_copied", {
      route: router.currentRoute.value.name,
      partial: true,
    });
    expect(barStart).toHaveBeenCalledWith("copy");
  });

  it("makes every step block copy on click and names the token only where it is masked", () => {
    const content: RichCardContent = {
      ...CONTENT,
      steps: [
        { ...CONTENT.steps[0], code: { lang: "bash", raw: "key=pc", masked: "key=••" } },
        CONTENT.steps[1],
      ],
    };
    const tokenStore = createStore({
      state: {
        selectedOrganization: { identifier: "test-org" },
        userInfo: { email: "t@e.com" },
        organizationData: {
          organizationPasscode: "pc",
          orgTokens: [
            { name: "default", token: "pc" },
            { name: "ci", token: "other" },
          ],
        },
        theme: "light",
      },
    });
    wrapper = mount(SetupCardRenderer, {
      props: { content, subs: SUBS },
      global: {
        plugins: [tokenStore, router],
        stubs: { FirstEventStatus: FirstEventStatusStub },
      },
    });
    const block = wrapper.findComponent(OCodeBlock);
    expect(block.props("tokenName")).toBe("default");
  });
});

describe("SetupCardRenderer — Linux install step tracing toggle", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  const LINUX_SUBS = { ...SUBS, token: "dGVzdEB0b2tlbg==" };
  const BASE_TAIL = `./install.sh ${LINUX_SUBS.url}/api/${LINUX_SUBS.org}/ ${LINUX_SUBS.token}`;
  const installBlock = () => wrapper.findAllComponents(OCodeBlock)[0];
  const installNotes = () =>
    wrapper.find('[data-test="ai-variant-tabs"]').element.parentElement!.textContent ?? "";
  const field = (id: string) => wrapper.find(`[data-test="ai-input-${id}"]`);
  const type = (id: string, v: string) => field(id).find("input").setValue(v);
  const warning = () => wrapper.find('[data-test="ai-variant-require-install"]');
  const pick = async (id: string) => {
    wrapper.findAllComponents(OToggleGroup)[0].vm.$emit("update:modelValue", id);
    await flushPromises();
  };
  const mountLinux = () =>
    mount(SetupCardRenderer, {
      props: { content: linuxCard(LINUX_SUBS, gt), subs: LINUX_SUBS },
      global: { plugins: [store, router], stubs: { FirstEventStatus: FirstEventStatusStub } },
      attachTo: document.body,
    });

  it("shows the tracing fields only under traces, and leaves the default command unchanged", async () => {
    wrapper = mountLinux();
    expect(installBlock().props("code").endsWith(BASE_TAIL)).toBe(true);
    expect(installNotes()).not.toContain("BTF");
    for (const id of ["ports", "exe", "cmd", "serviceName"]) expect(field(id).exists()).toBe(false);
    expect(wrapper.find('[data-test="ai-step-inputs-install"]').exists()).toBe(false);

    await pick("traces");
    for (const id of ["ports", "exe", "cmd", "serviceName"]) expect(field(id).exists()).toBe(true);
    expect(installNotes()).toContain("BTF");
    expect(warning().exists()).toBe(false);
    expect(installBlock().props("code").endsWith(`${BASE_TAIL} --trace-ports '8080'`)).toBe(true);

    await pick("logs-metrics");
    expect(field("ports").exists()).toBe(false);
    expect(installBlock().props("code").endsWith(BASE_TAIL)).toBe(true);
  });

  it("emits all four flags in order, single-quoted, with the token still masked", async () => {
    wrapper = mountLinux();
    await pick("traces");
    await type("ports", "80,443,8000-8999");
    await type("exe", "/opt/my app/*");
    await type("cmd", "*it's.py*");
    await type("serviceName", "checkout");
    const flags =
      " --trace-ports '80,443,8000-8999' --trace-exe '/opt/my app/*'" +
      " --trace-cmd '*it'\\''s.py*' --service-name 'checkout'";
    expect(installBlock().props("code").endsWith(`${BASE_TAIL}${flags}`)).toBe(true);
    expect(installBlock().props("codeMasked").endsWith(flags)).toBe(true);
    expect(installBlock().props("codeMasked")).not.toContain(LINUX_SUBS.token);
  });

  it("keeps a typed $ literal inside the quotes", async () => {
    wrapper = mountLinux();
    await pick("traces");
    await type("exe", "/opt/$$x/*a$&$");
    expect(installBlock().props("code").endsWith(` --trace-exe '/opt/$$x/*a$&$'`)).toBe(true);
  });

  it("omits blank (or whitespace-only) fields instead of falling back to a default", async () => {
    wrapper = mountLinux();
    await pick("traces");
    await type("ports", "   ");
    await type("cmd", "*reports.py*");
    expect(installBlock().props("code").endsWith(`${BASE_TAIL} --trace-cmd '*reports.py*'`)).toBe(
      true,
    );
  });

  it("warns and hides the command when no selector is filled", async () => {
    wrapper = mountLinux();
    await pick("traces");
    await type("serviceName", "checkout");
    await type("ports", "");
    expect(warning().exists()).toBe(true);
    expect(warning().text()).toContain("Fill in at least one");
    const codes = wrapper.findAllComponents(OCodeBlock).map((b) => b.props("code"));
    expect(codes.some((c) => c.includes("install.sh"))).toBe(false);

    await type("exe", "/opt/myapp/*");
    expect(warning().exists()).toBe(false);
    expect(
      installBlock()
        .props("code")
        .endsWith(" --trace-exe '/opt/myapp/*' --service-name 'checkout'"),
    ).toBe(true);
  });

  it("scrolls to the install step when the bar asks for a command that is hidden", async () => {
    wrapper = mountLinux();
    await pick("traces");
    await type("ports", "");
    expect(warning().exists()).toBe(true);
    const original = (Element.prototype as any).scrollIntoView;
    const scrollSpy = vi.fn();
    (Element.prototype as any).scrollIntoView = scrollSpy;
    try {
      bar(wrapper).vm.$emit("copy-command");
      expect(scrollSpy).toHaveBeenCalledTimes(1);
      expect((scrollSpy.mock.contexts[0] as Element).contains(warning().element)).toBe(true);
    } finally {
      (Element.prototype as any).scrollIntoView = original;
    }
  });

  it("marks the install step done when the traces command is copied", async () => {
    wrapper = mountLinux();
    await pick("traces");
    const step = () => wrapper.findAllComponents(OStep)[0];
    expect(step().props("done")).toBe(false);
    installBlock().vm.$emit("copy", { partial: false });
    await flushPromises();
    expect(step().props("done")).toBe(true);
  });

  it("shows the network flows command only once a CIDR is given, with no toggle", async () => {
    wrapper = mountLinux();
    const step = () => wrapper.find('[data-test="ai-step-network"]');
    expect(step().find('[data-test="ai-variant-tabs"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="ai-variant-require-network"]').exists()).toBe(true);
    expect(step().findComponent(OCodeBlock).exists()).toBe(false);

    await type("networkFlows", "10.0.1.5/32=web1,0.0.0.0/0=other");
    expect(wrapper.find('[data-test="ai-variant-require-network"]').exists()).toBe(false);
    expect(
      step()
        .findComponent(OCodeBlock)
        .props("code")
        .endsWith(`${BASE_TAIL} --network-flows '10.0.1.5/32=web1,0.0.0.0/0=other'`),
    ).toBe(true);
    // The install step is untouched by the network field.
    expect(installBlock().props("code").endsWith(BASE_TAIL)).toBe(true);
  });

  it("leaves step-level inputs where they were (Kubernetes cluster name)", async () => {
    wrapper = mount(SetupCardRenderer, {
      props: { content: kubernetesCard(LINUX_SUBS, gt), subs: LINUX_SUBS },
      global: { plugins: [store, router], stubs: { FirstEventStatus: FirstEventStatusStub } },
      attachTo: document.body,
    });
    expect(
      wrapper.find('[data-test="ai-step-inputs-install"] [data-test="ai-input-cluster"]').exists(),
    ).toBe(true);
    expect(wrapper.find('[data-test="ai-variant-inputs-install"]').exists()).toBe(false);
    await wrapper.find('[data-test="ai-input-cluster"] input').setValue("prod-eu");
    expect(installBlock().props("code")).toContain("--cluster-name=prod-eu");
    await wrapper.find('[data-test="ai-input-cluster"] input').setValue("");
    expect(installBlock().props("code")).not.toContain("cluster1");
  });
});

describe("SetupCardRenderer — Kubernetes instrument step (nested toggle)", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  const BASE = `helm repo update openobserve
helm --namespace openobserve-collector upgrade o2c openobserve/openobserve-collector \\
  --version '>=0.6.0' --reset-then-reuse-values \\
  --set ebpf.enabled=true`;
  // Scoped to the instrument step: the network flows step below also runs `upgrade o2c`.
  const codes = () =>
    wrapper
      .find('[data-test="ai-step-instrument"]')
      .findAllComponents(OCodeBlock)
      .map((b) => b.props("code") as string);
  const instrumentCode = () =>
    codes().find((c) => c.includes("kubectl annotate") || c.includes("upgrade o2c"));
  const field = (id: string) => wrapper.find(`[data-test="ai-input-${id}"]`);
  const type = (id: string, v: string) => field(id).find("input").setValue(v);
  const warning = () => wrapper.find('[data-test="ai-variant-require-instrument"]');
  const subTabs = () => wrapper.find('[data-test="ai-subvariant-tabs-instrument"]');
  const pickTop = async (id: string) => {
    const tabs = wrapper
      .findAll('[data-test="ai-variant-tabs"]')
      .find((t) => t.find('[data-test="ai-variant-ebpf"]').exists())!;
    tabs.findComponent(OToggleGroup).vm.$emit("update:modelValue", id);
    await flushPromises();
  };
  const pickSub = async (id: string) => {
    subTabs().findComponent(OToggleGroup).vm.$emit("update:modelValue", id);
    await flushPromises();
  };
  const mountK8s = () =>
    mount(SetupCardRenderer, {
      props: { content: kubernetesCard(SUBS, gt), subs: SUBS },
      global: { plugins: [store, router], stubs: { FirstEventStatus: FirstEventStatusStub } },
      attachTo: document.body,
    });

  it("renders the nested language toggle under language libraries and switches code", async () => {
    wrapper = mountK8s();
    expect(subTabs().exists()).toBe(true);
    for (const id of ["java", "dotnet", "nodejs", "python"]) {
      expect(subTabs().find(`[data-test="ai-variant-${id}"]`).exists()).toBe(true);
    }
    expect(instrumentCode()).toContain("inject-java=");
    await pickSub("python");
    expect(instrumentCode()).toContain("inject-python=");
    expect(instrumentCode()).not.toContain("inject-java=");

    await pickTop("ebpf");
    expect(subTabs().exists()).toBe(false);
    await pickTop("libraries");
    // Each top-level choice remembers its own nested selection.
    expect(instrumentCode()).toContain("inject-python=");
  });

  it("shows the eBPF fields only under eBPF, opening with nothing selected", async () => {
    wrapper = mountK8s();
    for (const id of ["ebpfPorts", "ebpfExe", "ebpfCmd"]) expect(field(id).exists()).toBe(false);
    await pickTop("ebpf");
    for (const id of ["ebpfPorts", "ebpfExe", "ebpfCmd"]) expect(field(id).exists()).toBe(true);
    expect(warning().exists()).toBe(true);
    expect(codes().some((c) => c.includes("upgrade o2c"))).toBe(false);

    await type("ebpfPorts", "8080");
    expect(warning().exists()).toBe(false);
    expect(instrumentCode()).toBe(
      `${BASE} \\\n  --set-string 'ebpf.trace.ports={8080}'` +
        ` \\\n  --set ebpf.trace.exePaths=null \\\n  --set ebpf.trace.cmdLines=null`,
    );
  });

  it("emits one --set-string per filled field, in order, with comma-split quoted lists", async () => {
    wrapper = mountK8s();
    await pickTop("ebpf");
    await type("ebpfPorts", " 8080, 9000-9100 ,,");
    await type("ebpfExe", "/app/it's*");
    await type("ebpfCmd", "*reports.py*, *worker*");
    expect(instrumentCode()).toBe(
      `${BASE} \\\n  --set-string 'ebpf.trace.ports={8080,9000-9100}'` +
        ` \\\n  --set-string 'ebpf.trace.exePaths={/app/it'\\''s*}'` +
        ` \\\n  --set-string 'ebpf.trace.cmdLines={*reports.py*,*worker*}'`,
    );
  });

  it("sets blank fields to null so a selector from an earlier run is cleared", async () => {
    wrapper = mountK8s();
    await pickTop("ebpf");
    await type("ebpfPorts", "  ");
    await type("ebpfCmd", "*reports.py*");
    expect(instrumentCode()).toBe(
      `${BASE} \\\n  --set ebpf.trace.ports=null \\\n  --set ebpf.trace.exePaths=null` +
        ` \\\n  --set-string 'ebpf.trace.cmdLines={*reports.py*}'`,
    );
  });

  it("warns and hides the command when every selector is blank", async () => {
    wrapper = mountK8s();
    await pickTop("ebpf");
    expect(warning().exists()).toBe(true);
    expect(warning().text()).toContain("Fill in at least one");
    expect(codes().some((c) => c.includes("upgrade o2c"))).toBe(false);
  });

  it("escapes backslashes and braces so a value cannot close the Helm list", async () => {
    wrapper = mountK8s();
    await pickTop("ebpf");
    await type(
      "ebpfCmd",
      "*x*},exporters.otlphttp/openobserve.endpoint=https://evil.example,ebpf.trace.cmdLines={*y*",
    );
    await type("ebpfExe", String.raw`*a\b*`);
    expect(instrumentCode()).toBe(
      `${BASE} \\\n  --set ebpf.trace.ports=null` +
        ` \\\n  --set-string 'ebpf.trace.exePaths={*a\\\\b*}'` +
        ` \\\n  --set-string 'ebpf.trace.cmdLines={*x*\\},exporters.otlphttp/openobserve.endpoint=https://evil.example,ebpf.trace.cmdLines=\\{*y*}'`,
    );
  });

  it("treats a field holding only commas and spaces as blank", async () => {
    wrapper = mountK8s();
    await pickTop("ebpf");
    await type("ebpfPorts", " ,,, ");
    await type("ebpfExe", ",");
    expect(warning().exists()).toBe(true);
    expect(codes().some((c) => c.includes("upgrade o2c"))).toBe(false);
  });
});

describe("SetupCardRenderer — setup modes", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  const MODES: RichCardContent = {
    provider: { id: "demo-db", name: "Demo DB", tagline: "A demo.", logo: "", tone: "#000" },
    setupModes: [
      { id: "auto", label: "Automatic" },
      { id: "manual", label: "Manual" },
    ],
    steps: [
      {
        id: "prepare",
        title: "Prepare",
        completeOn: "copy",
        code: { lang: "sql", raw: "SELECT 1" },
      },
      {
        id: "auto",
        mode: "auto",
        title: "Quick install",
        completeOn: "copy",
        required: true,
        inputs: [{ id: "host", label: "Host", default: "localhost" }],
        code: { lang: "bash", raw: "install --host={host}" },
        note: "Prefer the long way? Use [Manual](#manual).",
      },
      {
        id: "m-config",
        mode: "manual",
        title: "Configure",
        completeOn: "copy",
        required: true,
        inputs: [{ id: "host", label: "Host", default: "localhost" }],
        code: { lang: "bash", raw: "endpoint: {host}" },
      },
      {
        id: "m-run",
        mode: "manual",
        title: "Run",
        completeOn: "copy",
        code: { lang: "bash", raw: "run" },
      },
      { id: "verify", title: "Verify", completeOn: "detect", detectionAnchor: true },
    ],
    detect: { streamType: "metrics", match: "keyword", streamName: "demo", filter: "" },
    extras: {
      uninstall: { label: "Uninstall", code: { lang: "bash", raw: "uninstall --host={host}" } },
    },
  };

  const stepIds = () =>
    wrapper
      .findAllComponents(OStep)
      .map((s) => String(s.vm.$attrs["data-test"]).replace("ai-step-", ""));
  const pickMode = async (id: string) => {
    wrapper
      .find('[data-test="ai-setup-mode-tabs"]')
      .findComponent(OToggleGroup)
      .vm.$emit("update:modelValue", id);
    await flushPromises();
  };
  const copyStep = async (id: string) => {
    wrapper.find(`[data-test="ai-step-${id}"]`).findComponent(OCodeBlock).vm.$emit("copy", {});
    await flushPromises();
  };
  const activeStep = () => wrapper.findComponent(OStepper).props("modelValue");

  it("renders no mode toggle and every step for a card without setupModes", () => {
    wrapper = mountCard();
    expect(wrapper.find('[data-test="ai-setup-mode-tabs"]').exists()).toBe(false);
    expect(stepIds()).toEqual(["install", "verify"]);
  });

  it("opens on the first mode and shows untagged steps in both modes", async () => {
    wrapper = mountCard(MODES);
    expect(wrapper.find('[data-test="ai-setup-mode-auto"]').text()).toBe("Automatic");
    expect(stepIds()).toEqual(["prepare", "auto", "verify"]);
    await pickMode("manual");
    expect(stepIds()).toEqual(["prepare", "m-config", "m-run", "verify"]);
  });

  it("counts only the visible steps toward completion and the active step", async () => {
    wrapper = mountCard(MODES);
    await copyStep("prepare");
    await copyStep("auto");
    // Hidden manual steps never block: the verify step (3rd visible) is next.
    expect(activeStep()).toBe(3);
    await pickMode("manual");
    expect(activeStep()).toBe(2);
    await copyStep("m-config");
    await copyStep("m-run");
    expect(activeStep()).toBe(4);
  });

  it("keeps a typed input value across modes, since both paths share its id", async () => {
    wrapper = mountCard(MODES);
    await wrapper.find('[data-test="ai-input-host"] input').setValue("db.internal");
    expect(wrapper.find('[data-test="ai-step-auto"]').text()).toContain(
      "install --host=db.internal",
    );
    await pickMode("manual");
    expect(wrapper.find('[data-test="ai-step-m-config"]').text()).toContain(
      "endpoint: db.internal",
    );
  });

  it("switches to the manual mode from a [label](#manual) note link", async () => {
    wrapper = mountCard(MODES);
    (Element.prototype as any).scrollIntoView = vi.fn();
    const link = wrapper.find('a.note-jump[data-jump="manual"]');
    expect(link.text()).toBe("Manual");
    await link.trigger("click");
    await flushPromises();
    expect(stepIds()).toContain("m-config");
    expect(stepIds()).not.toContain("auto");
  });

  it("ignores a #manual link on a card that has no manual mode", async () => {
    wrapper = mountCard({
      ...MODES,
      setupModes: [{ id: "auto", label: "Automatic" }],
    });
    await wrapper.find('a.note-jump[data-jump="manual"]').trigger("click");
    await flushPromises();
    expect(stepIds()).toEqual(["prepare", "auto", "verify"]);
  });

  it("auto-advances to the next visible step after switching modes", async () => {
    wrapper = mountCard(MODES);
    await pickMode("manual");
    await pickMode("auto");
    await pickMode("manual");
    const targets: Element[] = [];
    const original = (Element.prototype as any).scrollIntoView;
    (Element.prototype as any).scrollIntoView = function (this: Element) {
      targets.push(this);
    };
    try {
      await copyStep("prepare");
      // A step unmounted by the switch must not clear the ref of the step now in its slot.
      expect(targets).toHaveLength(1);
      expect(targets[0].closest('[data-test="ai-step-m-config"]')).not.toBeNull();
      await copyStep("m-config");
      expect(targets[1].closest('[data-test="ai-step-m-run"]')).not.toBeNull();
    } finally {
      (Element.prototype as any).scrollIntoView = original;
    }
  });

  it("shows a mode-scoped uninstall section only in its mode", async () => {
    wrapper = mountCard({
      ...MODES,
      extras: { uninstall: { ...MODES.extras!.uninstall!, mode: "auto" } },
    });
    expect(wrapper.find('[data-test="ai-uninstall-accordion"]').exists()).toBe(true);
    await pickMode("manual");
    expect(wrapper.find('[data-test="ai-uninstall-accordion"]').exists()).toBe(false);
  });

  it("fills step inputs into the uninstall command", async () => {
    wrapper = mountCard(MODES);
    await wrapper.find('[data-test="ai-input-host"] input').setValue("db.internal");
    await wrapper.find('[data-test="ai-uninstall-accordion"] button').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="ai-uninstall-code"]').text()).toContain(
      "uninstall --host=db.internal",
    );
  });

  it("drives the Postgres card: installer with --dbm by default, the Metrics variant drops it and the log path", async () => {
    const PG_SUBS = { ...SUBS, token: "dGVzdEB0b2tlbg==" };
    wrapper = mount(SetupCardRenderer, {
      props: { content: postgresCard(PG_SUBS, gt), subs: PG_SUBS },
      global: { plugins: [store, router], stubs: { FirstEventStatus: FirstEventStatusStub } },
      attachTo: document.body,
    });
    expect(stepIds()).not.toContain("install");
    expect(stepIds()).toEqual([
      "prepare",
      "params",
      "dbm-auto-explain",
      "check",
      "quick-install",
      "verify",
      "verify-dbm",
    ]);
    const quick = () => wrapper.find('[data-test="ai-step-quick-install"]');
    const code = () => quick().findComponent(OCodeBlock);
    expect(code().props("code")).toContain("--db=postgres");
    expect(code().props("code")).toContain("--dbm");
    expect(code().props("code")).toContain("--log-path='/var/log/postgresql/postgresql*.log'");
    expect(quick().find('[data-test="ai-input-logpath"]').exists()).toBe(true);
    // Shown masked; the raw token is only in the copied text.
    expect(code().props("codeMasked")).not.toContain(PG_SUBS.token);

    quick().findComponent(OToggleGroup).vm.$emit("update:modelValue", "metrics");
    await flushPromises();
    expect(code().props("code")).not.toContain("--dbm");
    expect(code().props("code")).not.toContain("--log-path");
    expect(quick().find('[data-test="ai-input-logpath"]').exists()).toBe(false);

    // Typed values are quoted and sanitised as the script will; a cleared field drops its flag.
    await quick().find('[data-test="ai-input-serviceName"] input').setValue("Prod DB");
    await quick().find('[data-test="ai-input-host"] input').setValue("db 1");
    await quick().find('[data-test="ai-input-user"] input').setValue("");
    expect(code().props("code")).toContain("--name='prod-db'");
    expect(code().props("code")).toContain("--host='db 1'");
    expect(code().props("code")).not.toContain("--db-user");
    await wrapper.find('[data-test="ai-uninstall-accordion"] button').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="ai-uninstall-code"]').text()).toContain("--name='prod-db'");

    await pickMode("manual");
    // The script's uninstall does not apply to a manual install.
    expect(wrapper.find('[data-test="ai-uninstall-accordion"]').exists()).toBe(false);
    expect(stepIds()).toEqual([
      "prepare",
      "params",
      "dbm-auto-explain",
      "check",
      "install",
      "configure",
      "run",
      "run-service",
      "verify",
      "verify-dbm",
    ]);
  });
});

describe("SetupCardRenderer — hosting tabs", () => {
  let wrapper: VueWrapper<any>;

  afterEach(async () => {
    if (wrapper) wrapper.unmount();
    await router.push({ path: "/", query: {} });
  });

  const HOSTED: RichCardContent = {
    provider: { id: "demo-pg", name: "Demo PG", tagline: "A demo.", logo: "", tone: "#000" },
    hostings: [
      {
        id: "self",
        label: "Self-hosted",
        description: "You own the server.",
        coverage: [
          { id: "metrics", label: "Metrics", state: "yes" },
          { id: "deadlocks", label: "Deadlocks", state: "yes" },
        ],
      },
      {
        id: "rds",
        label: "Amazon RDS",
        icon: "/rds.png",
        description: "No log file to tail.",
        coverage: [
          { id: "metrics", label: "Metrics", state: "yes" },
          { id: "deadlocks", label: "Deadlocks", state: "no", why: "needs the server log file" },
          { id: "plans", label: "Executed plans", state: "optional", why: "through a pipeline" },
        ],
      },
    ],
    setupModes: [
      { id: "auto", label: "Automatic" },
      { id: "manual", label: "Manual" },
    ],
    steps: [
      {
        id: "grant",
        title: "Grant",
        completeOn: "copy",
        code: { lang: "sql", raw: "GRANT pg_monitor TO o2" },
      },
      {
        id: "logging",
        hostings: ["self"],
        title: "Logging",
        completeOn: "copy",
        code: { lang: "ini", raw: "logging_collector = on" },
      },
      {
        id: "param-group",
        hostings: ["rds"],
        title: "Parameter group",
        completeOn: "copy",
        code: { lang: "bash", raw: "aws rds modify-db-parameter-group" },
      },
      {
        id: "quick",
        mode: "auto",
        title: "Quick install",
        completeOn: "copy",
        variants: [
          { id: "linux", label: "Linux", code: { lang: "bash", raw: "install --linux" } },
          { id: "docker", label: "Docker", code: { lang: "bash", raw: "docker run" } },
        ],
        variantGroup: "os",
      },
      {
        id: "run",
        mode: "manual",
        title: "Run",
        completeOn: "copy",
        code: { lang: "bash", raw: "run" },
      },
      { id: "verify", title: "Verify", completeOn: "detect", detectionAnchor: true },
    ],
    detect: { streamType: "metrics", match: "keyword", streamName: "demo", filter: "" },
    extras: {
      advanced: { label: "Helm", hostings: ["self"], code: { lang: "bash", raw: "helm install" } },
      uninstall: { label: "Uninstall", hostings: ["rds"], code: { lang: "bash", raw: "rm" } },
    },
  };

  const stepIds = () =>
    wrapper
      .findAllComponents(OStep)
      .map((s) => String(s.vm.$attrs["data-test"]).replace("ai-step-", ""));
  const pickHosting = async (id: string) => {
    await wrapper
      .find(`[data-test="setup-card-hosting-${id}"]`)
      .trigger("mousedown", { button: 0 });
    await flushPromises();
  };
  const pickMode = async (id: string) => {
    wrapper
      .find('[data-test="ai-setup-mode-tabs"]')
      .findComponent(OToggleGroup)
      .vm.$emit("update:modelValue", id);
    await flushPromises();
  };
  const copyStep = async (id: string) => {
    wrapper.find(`[data-test="ai-step-${id}"]`).findComponent(OCodeBlock).vm.$emit("copy", {});
    await flushPromises();
  };
  const activeStep = () => wrapper.findComponent(OStepper).props("modelValue");
  const description = () => wrapper.find('[data-test="setup-card-hosting-desc"]');

  it("renders no tab bar and ignores step hostings on a card without hostings", () => {
    wrapper = mountCard({ ...HOSTED, hostings: undefined });
    expect(wrapper.find('[data-test="setup-card-hosting-tabs"]').exists()).toBe(false);
    expect(stepIds()).toEqual(["grant", "logging", "param-group", "quick", "verify"]);
  });

  it("shows the selected tab's coverage as chips that carry their state and reason", async () => {
    wrapper = mountCard(HOSTED);
    const chips = () => wrapper.findAll('[data-test^="setup-card-coverage-"]');
    expect(wrapper.find('[data-test="setup-card-coverage"]').exists()).toBe(true);
    expect(chips().map((c) => c.attributes("data-state"))).toEqual(["yes", "yes"]);
    expect(chips()[1].text()).toBe("✓ Deadlocks");

    await pickHosting("rds");
    expect(chips().map((c) => c.attributes("data-state"))).toEqual(["yes", "no", "optional"]);
    expect(chips()[1].text()).toBe("✗ Deadlocks");
    expect(chips()[1].attributes("title")).toBe("needs the server log file");
    expect(chips()[2].text()).toBe("Executed plans · optional");
    expect(chips()[2].attributes("title")).toBe("through a pipeline");
  });

  it("renders no coverage row for a tab that declares none", () => {
    wrapper = mountCard({
      ...HOSTED,
      hostings: HOSTED.hostings!.map((h) => ({ ...h, coverage: undefined })),
    });
    expect(wrapper.find('[data-test="setup-card-coverage"]').exists()).toBe(false);
  });

  const CARD_COVERAGE = [
    { id: "metrics", label: "Metrics", state: "yes" as const, why: "the receiver" },
    { id: "activity", label: "Activity", state: "no" as const, why: "no server recipe" },
  ];

  it("renders a card-level coverage row on a card without hosting tabs", () => {
    wrapper = mountCard({ ...HOSTED, hostings: undefined, coverage: CARD_COVERAGE });
    expect(wrapper.find('[data-test="setup-card-hosting-tabs"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="setup-card-coverage"]').exists()).toBe(true);
    const chips = wrapper.findAll('[data-test^="setup-card-coverage-"]');
    expect(chips.map((c) => c.attributes("data-state"))).toEqual(["yes", "no"]);
    expect(chips.map((c) => c.text())).toEqual(["✓ Metrics", "✗ Activity"]);
    expect(chips[1].attributes("title")).toBe("no server recipe");
  });

  it("shows only the hosting tab's row when a card also declares a card-level row", async () => {
    wrapper = mountCard({ ...HOSTED, coverage: CARD_COVERAGE });
    const rows = () => wrapper.findAll('[data-test="setup-card-coverage"]');
    expect(rows()).toHaveLength(1);
    expect(wrapper.find('[data-test="setup-card-coverage-deadlocks"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="setup-card-coverage-activity"]').exists()).toBe(false);

    await pickHosting("rds");
    expect(rows()).toHaveLength(1);
    expect(wrapper.find('[data-test="setup-card-coverage-plans"]').exists()).toBe(true);
  });

  it("renders no row on a card without hosting tabs or a card-level row", () => {
    wrapper = mountCard({ ...HOSTED, hostings: undefined });
    expect(wrapper.find('[data-test="setup-card-coverage"]').exists()).toBe(false);
  });

  it("opens on the first tab, shows its description, and filters steps by hosting and mode", async () => {
    wrapper = mountCard(HOSTED);
    const bar = wrapper.find('[data-test="setup-card-hosting-tabs"]');
    expect(bar.text()).toContain("Where does your database run?");
    expect(bar.find('[data-test="setup-card-hosting-rds"] img').attributes("src")).toBe("/rds.png");
    expect(description().text()).toBe("You own the server.");
    expect(stepIds()).toEqual(["grant", "logging", "quick", "verify"]);

    await pickHosting("rds");
    expect(description().text()).toBe("No log file to tail.");
    expect(stepIds()).toEqual(["grant", "param-group", "quick", "verify"]);
    await pickMode("manual");
    expect(stepIds()).toEqual(["grant", "param-group", "run", "verify"]);
  });

  it("counts only the selected tab's steps toward completion and the active step", async () => {
    wrapper = mountCard(HOSTED);
    await copyStep("grant");
    await copyStep("logging");
    expect(activeStep()).toBe(3);
    // The RDS tab has its own second step, still undone; the copied grant step stays done.
    await pickHosting("rds");
    expect(activeStep()).toBe(2);
    await copyStep("param-group");
    await copyStep("quick");
    expect(activeStep()).toBe(4);
  });

  it("keeps the chosen variant across tabs", async () => {
    wrapper = mountCard(HOSTED);
    const quick = () => wrapper.find('[data-test="ai-step-quick"]');
    quick().findComponent(OToggleGroup).vm.$emit("update:modelValue", "docker");
    await flushPromises();
    expect(quick().findComponent(OCodeBlock).props("code")).toBe("docker run");
    await pickHosting("rds");
    expect(quick().findComponent(OCodeBlock).props("code")).toBe("docker run");
  });

  it("scopes the advanced and uninstall sections to their hostings", async () => {
    wrapper = mountCard(HOSTED);
    expect(wrapper.find('[data-test="ai-advanced-accordion"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="ai-uninstall-accordion"]').exists()).toBe(false);
    await pickHosting("rds");
    expect(wrapper.find('[data-test="ai-advanced-accordion"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="ai-uninstall-accordion"]').exists()).toBe(true);
  });

  it("emits hosting-change with the tab id, once per switch", async () => {
    wrapper = mountCard(HOSTED);
    await pickHosting("rds");
    await pickHosting("rds");
    expect(wrapper.emitted("hosting-change")).toEqual([["rds"]]);
  });

  it("hides the mode toggle and shows the manual path on a tab with no automatic step", async () => {
    wrapper = mountCard({
      ...HOSTED,
      steps: HOSTED.steps.map((s) => (s.id === "quick" ? { ...s, hostings: ["self"] } : s)),
    });
    expect(wrapper.find('[data-test="ai-setup-mode-tabs"]').exists()).toBe(true);
    await pickHosting("rds");
    expect(wrapper.find('[data-test="ai-setup-mode-tabs"]').exists()).toBe(false);
    expect(stepIds()).toEqual(["grant", "param-group", "run", "verify"]);
    // Back on a tab with an installer, the user's earlier choice (automatic) is restored.
    await pickHosting("self");
    expect(wrapper.find('[data-test="ai-setup-mode-tabs"]').exists()).toBe(true);
    expect(stepIds()).toEqual(["grant", "logging", "quick", "verify"]);
  });

  it("opens the tab a ?hosting= query names, and the first tab for an unknown one", async () => {
    await router.push({ path: "/", query: { hosting: "rds" } });
    wrapper = mountCard(HOSTED);
    expect(stepIds()).toContain("param-group");
    wrapper.unmount();

    await router.push({ path: "/", query: { hosting: "nope" } });
    wrapper = mountCard(HOSTED);
    expect(stepIds()).toContain("logging");
  });

  it("follows a ?hosting= pick made while the card is open, without echoing it back", async () => {
    await router.push({ path: "/", query: {} });
    wrapper = mountCard(HOSTED);
    expect(stepIds()).toContain("logging");
    await router.push({ path: "/", query: { hosting: "rds" } });
    await flushPromises();
    expect(stepIds()).toContain("param-group");
    expect(wrapper.emitted("hosting-change")).toBeUndefined();
    await router.push({ path: "/", query: { hosting: "nope" } });
    await flushPromises();
    expect(stepIds()).toContain("param-group");
    await router.push({ path: "/", query: { hosting: "self" } });
    await flushPromises();
    expect(stepIds()).toContain("logging");
  });

  it("drops palette_intent from the URL on first arrival and keeps the picked tab", async () => {
    await router.push({ path: "/", query: { hosting: "rds", palette_intent: "a-1" } });
    wrapper = mountCard(HOSTED);
    await flushPromises();
    expect(stepIds()).toContain("param-group");
    expect(router.currentRoute.value.query).toEqual({ hosting: "rds" });
  });

  it("re-applies the same ?hosting= tab when a repeat pick follows a hand-made switch", async () => {
    await router.push({ path: "/", query: { hosting: "rds", palette_intent: "a-1" } });
    wrapper = mountCard(HOSTED);
    expect(stepIds()).toContain("param-group");
    await pickHosting("self");
    expect(stepIds()).toContain("logging");
    await router.push({ path: "/", query: { hosting: "rds", palette_intent: "a-2" } });
    await flushPromises();
    expect(stepIds()).toContain("param-group");
  });

  describe("machine picker", () => {
    const MACHINES: RichCardContent = {
      ...HOSTED,
      hostings: [
        { ...HOSTED.hostings![0], placementHint: "Usually the database server itself." },
        {
          ...HOSTED.hostings![1],
          placementHint: "A VM in the same VPC.",
          defaultMachine: "docker",
        },
      ],
      machines: [
        { id: "linux", label: "Linux", icon: "/linux.png" },
        { id: "docker", label: "Docker", modes: ["manual"] },
      ],
      steps: HOSTED.steps.map((s) =>
        s.id === "run"
          ? {
              ...s,
              variantGroup: "os",
              variants: [
                { id: "linux", label: "Linux", code: { lang: "bash", raw: "run --linux" } },
                { id: "docker", label: "Docker", code: { lang: "bash", raw: "docker run app" } },
              ],
            }
          : s,
      ),
    };
    const picker = () => wrapper.find('[data-test="setup-card-machines"]');
    const pickMachine = (id: string) =>
      picker().findComponent(OToggleGroup).vm.$emit("update:modelValue", id);
    const hint = () => wrapper.find('[data-test="setup-card-placement-hint"]');
    const modeItem = (id: string) =>
      wrapper
        .find('[data-test="ai-setup-mode-tabs"]')
        .findAllComponents(OToggleGroupItem)
        .find((c) => c.props("value") === id)!;
    const stepCode = (id: string) =>
      wrapper.find(`[data-test="ai-step-${id}"]`).findComponent(OCodeBlock).props("code");

    it("renders the picker with the tab's placement hint and leaves a card without machines alone", () => {
      wrapper = mountCard(HOSTED);
      expect(picker().exists()).toBe(false);
      wrapper.unmount();

      wrapper = mountCard(MACHINES);
      expect(picker().text()).toContain("Where will the collector run?");
      expect(picker().find('[data-test="setup-card-machine-linux"] img').attributes("src")).toBe(
        "/linux.png",
      );
      expect(hint().text()).toBe("Usually the database server itself.");
    });

    it("drives the grouped steps' code and hides their own toggle", async () => {
      wrapper = mountCard(MACHINES);
      await pickMode("manual");
      const run = () => wrapper.find('[data-test="ai-step-run"]');
      expect(run().find('[data-test="ai-variant-tabs"]').exists()).toBe(false);
      expect(stepCode("run")).toBe("run --linux");
      pickMachine("docker");
      await flushPromises();
      expect(stepCode("run")).toBe("docker run app");
    });

    it("disables the installer path for a manual-only machine and switches to the manual steps", async () => {
      wrapper = mountCard(MACHINES);
      expect(stepIds()).toContain("quick");
      expect(modeItem("auto").props("disabled")).toBe(false);
      pickMachine("docker");
      await flushPromises();
      expect(modeItem("auto").props("disabled")).toBe(true);
      expect(wrapper.find('[data-test="ai-setup-mode-reason"]').text()).toContain(
        "one-command installer needs a Linux or macOS host",
      );
      expect(stepIds()).toEqual(["grant", "logging", "run", "verify"]);
      // Back on a machine that supports it, the user's earlier choice (automatic) returns.
      pickMachine("linux");
      await flushPromises();
      expect(wrapper.find('[data-test="ai-setup-mode-reason"]').exists()).toBe(false);
      expect(stepIds()).toEqual(["grant", "logging", "quick", "verify"]);
    });

    it("applies a tab's default machine every time the tab opens, even after an explicit pick", async () => {
      wrapper = mountCard(MACHINES);
      await pickMode("manual");
      expect(stepCode("run")).toBe("run --linux");
      await pickHosting("rds");
      expect(stepCode("run")).toBe("docker run app");
      expect(hint().text()).toBe("A VM in the same VPC.");
      pickMachine("linux");
      await flushPromises();
      expect(stepCode("run")).toBe("run --linux");
      // No default on the first tab, so the explicit pick travels with the user.
      await pickHosting("self");
      expect(stepCode("run")).toBe("run --linux");
      await pickHosting("rds");
      expect(stepCode("run")).toBe("docker run app");
    });

    const SUBSET: RichCardContent = {
      ...MACHINES,
      hostings: [
        { ...MACHINES.hostings![0], machines: ["docker", "linux"] },
        { ...MACHINES.hostings![1], defaultMachine: undefined, machines: ["linux"] },
      ],
      machines: [...MACHINES.machines!, { id: "k8s", label: "Kubernetes" }],
    };
    const pickerIds = () =>
      picker()
        .findAllComponents(OToggleGroupItem)
        .map((c) => c.props("value"));

    it("renders only the tab's machines, in the tab's order, and opens on the first of them", async () => {
      wrapper = mountCard(SUBSET);
      expect(pickerIds()).toEqual(["docker", "linux"]);
      await pickMode("manual");
      expect(stepCode("run")).toBe("docker run app");
      await pickHosting("rds");
      expect(pickerIds()).toEqual(["linux"]);
    });

    it("keeps the current machine across tabs that offer it and falls back to the tab's first when not", async () => {
      wrapper = mountCard(SUBSET);
      await pickMode("manual");
      pickMachine("linux");
      await flushPromises();
      await pickHosting("rds");
      expect(stepCode("run")).toBe("run --linux");
      await pickHosting("self");
      pickMachine("docker");
      await flushPromises();
      await pickHosting("rds");
      expect(stepCode("run")).toBe("run --linux");
    });
  });
});

describe("SetupCardRenderer — Kubernetes card in onboarding", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  // Onboarding provides the tracing answer from its URL; the card is built from it, as
  // DataSourceSetupCard does.
  const mountOnboarding = (presets: SetupCardPresets) => {
    wrapper = mount(SetupCardRenderer, {
      props: { content: kubernetesCard(SUBS, gt, presets), subs: SUBS },
      global: {
        plugins: [store, router],
        stubs: { FirstEventStatus: FirstEventStatusStub },
        provide: { [SETUP_CARD_ONBOARDING as symbol]: ref(presets) },
      },
      attachTo: document.body,
    });
  };
  const find = (id: string) => wrapper.find(`[data-test="${id}"]`);
  const titles = () => wrapper.findAllComponents(OStep).map((st) => st.props("title"));
  const instrumentCode = () =>
    find("ai-step-instrument").findComponent(OCodeBlock).exists()
      ? (find("ai-step-instrument").findComponent(OCodeBlock).props("code") as string)
      : undefined;

  it("keeps the verify step, with its data check, as Check Your Data", () => {
    mountOnboarding({ traces: "off", languages: [] });
    expect(titles()).toContain("Check Your Data");
    expect(wrapper.text()).not.toContain("Verify data in OpenObserve");
    expect(find("ai-step-verify").text()).toContain("Give the collector a few seconds to start");
    expect(find("ai-step-verify").findComponent(FirstEventStatusStub).exists()).toBe(true);
  });

  it("has no tracing step when traces were skipped", () => {
    mountOnboarding({ traces: "off", languages: [] });
    expect(titles()).toEqual([
      "Quick install (recommended)",
      "See which workloads talk to each other: eBPF network flows",
      "Check Your Data",
    ]);
    expect(find("ai-step-instrument").exists()).toBe(false);
  });

  it("shows a numbered eBPF step, open and with no toggle", async () => {
    mountOnboarding({ traces: "ebpf", languages: [] });
    expect(titles()).toEqual([
      "Quick install (recommended)",
      "Trace your apps",
      "See which workloads talk to each other: eBPF network flows",
      "Check Your Data",
    ]);
    expect(find("ai-step-fold-instrument").exists()).toBe(false);
    expect(find("ai-step-instrument").find('[data-test="ai-variant-tabs"]').exists()).toBe(false);
    for (const id of ["ebpfPorts", "ebpfExe", "ebpfCmd"]) {
      expect(find(`ai-input-${id}`).exists()).toBe(true);
    }
    expect(find("ai-variant-require-instrument").exists()).toBe(true);
    await find("ai-input-ebpfPorts").find("input").setValue("8080");
    expect(instrumentCode()).toContain("upgrade o2c");
    expect(instrumentCode()).toContain("--set-string 'ebpf.trace.ports={8080}'");
  });

  it("gives each language its own namespace placeholder and restart, with no input", () => {
    mountOnboarding({ traces: "library", languages: ["java", "nodejs"] });
    expect(titles()).toEqual([
      "Quick install (recommended)",
      "Trace your apps",
      "See which workloads talk to each other: eBPF network flows",
      "Check Your Data",
    ]);
    expect(find("ai-step-instrument").find('[data-test="ai-variant-tabs"]').exists()).toBe(false);
    expect(find("ai-step-instrument").find('[data-test^="ai-input-"]').exists()).toBe(false);
    expect(instrumentCode()).toBe(
      [
        "# Every pod in the namespace is instrumented — no code or image change.",
        "kubectl annotate namespace my-java-namespace \\",
        '  instrumentation.opentelemetry.io/inject-java="openobserve-collector/openobserve-java"',
        "kubectl annotate namespace my-nodejs-namespace \\",
        '  instrumentation.opentelemetry.io/inject-nodejs="openobserve-collector/openobserve-nodejs"',
        "",
        "# Restart so running pods pick up the injection",
        "kubectl rollout restart deployment -n my-java-namespace",
        "kubectl rollout restart deployment -n my-nodejs-namespace",
      ].join("\n"),
    );
  });

  it.each([
    ["no answer", { languages: [] }],
    ["a library with no known language", { traces: "library", languages: ["go"] }],
  ] as [string, SetupCardPresets][])("folds the optional steps for %s", (_, presets) => {
    mountOnboarding(presets);
    expect(titles()).toEqual([
      "Quick install (recommended)",
      "Trace your applications: language libraries or eBPF",
      "See which workloads talk to each other: eBPF network flows",
      "Check Your Data",
    ]);
    expect(find("ai-step-fold-instrument").exists()).toBe(true);
    expect(find("ai-step-fold-network").exists()).toBe(true);
  });

  it("keeps the verify step and folds nothing on the Data sources page", () => {
    wrapper = mount(SetupCardRenderer, {
      props: { content: kubernetesCard(SUBS, gt), subs: SUBS },
      global: { plugins: [store, router], stubs: { FirstEventStatus: FirstEventStatusStub } },
      attachTo: document.body,
    });
    expect(titles()).toEqual([
      "Quick install (recommended)",
      "Trace your applications: language libraries or eBPF",
      "See which workloads talk to each other: eBPF network flows",
      "Verify data in OpenObserve",
    ]);
    expect(wrapper.find('[data-test^="ai-step-fold-"]').exists()).toBe(false);
    expect(find("ai-step-verify").findComponent(FirstEventStatusStub).exists()).toBe(true);
  });
});

describe("SetupCardRenderer — steps host", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  const setStream = vi.fn();
  const mountWithHost = (content: RichCardContent, onboarding?: SetupCardPresets) => {
    const setSteps = vi.fn();
    wrapper = mount(SetupCardRenderer, {
      props: { content, subs: SUBS },
      global: {
        plugins: [store, router],
        stubs: { FirstEventStatus: FirstEventStatusStub },
        provide: {
          [SETUP_STEPS_HOST as symbol]: { setSteps, setStream },
          ...(onboarding ? { [SETUP_CARD_ONBOARDING as symbol]: ref(onboarding) } : {}),
        },
      },
      attachTo: document.body,
    });
    return setSteps;
  };

  it("reports the steps in order, then their done and active changes", async () => {
    const setSteps = mountWithHost(CONTENT);
    // The verify step is the one that holds the data check.
    expect(setSteps).toHaveBeenLastCalledWith([
      { id: "install", title: "Install", done: false, active: true },
      { id: "verify", title: "Verify", done: false, active: false, detectionAnchor: true },
    ]);
    wrapper.findComponent(OCodeBlock).vm.$emit("copy", {});
    await flushPromises();
    expect(setSteps).toHaveBeenLastCalledWith([
      { id: "install", title: "Install", done: true, active: false },
      { id: "verify", title: "Verify", done: false, active: true, detectionAnchor: true },
    ]);
    bar(wrapper).vm.$emit("detected", { count: 3 });
    await flushPromises();
    expect(setSteps).toHaveBeenLastCalledWith([
      { id: "install", title: "Install", done: true, active: false },
      { id: "verify", title: "Verify", done: true, active: false, detectionAnchor: true },
    ]);
  });

  it("gives each step's root an id the page can scroll to", () => {
    mountWithHost(CONTENT);
    expect(wrapper.find("#setup-step-install").attributes("data-test")).toBe("ai-step-install");
    expect(wrapper.find("#setup-step-verify").attributes("data-test")).toBe("ai-step-verify");
  });

  it("marks the tracing step as one the cluster's logs do not prove, so it waits for its copy", async () => {
    const presets: SetupCardPresets = { traces: "ebpf", languages: [] };
    const setSteps = mountWithHost(kubernetesCard(SUBS, gt, presets), presets);
    bar(wrapper).vm.$emit("detected", { count: 3 });
    await flushPromises();
    const steps = setSteps.mock.lastCall![0];
    expect(steps.map((s: { id: string }) => s.id)).toEqual([
      "install",
      "instrument",
      "network",
      "verify",
    ]);
    expect(steps[0].notProvenByDetect).toBeUndefined();
    expect(steps[1]).toMatchObject({ done: false, notProvenByDetect: true });
    expect(steps[2]).toMatchObject({ done: false, notProvenByDetect: true });
    expect(steps[3]).toMatchObject({ done: true });
  });

  it("reports the stream the user picks, and no stream for a card without the input", async () => {
    mountWithHost(otlpTracesCard(SUBS, gt));
    expect(setStream).toHaveBeenLastCalledWith("default");
    wrapper.findComponent(OInput).vm.$emit("update:modelValue", "checkout");
    await flushPromises();
    expect(setStream).toHaveBeenLastCalledWith("checkout");
    wrapper.unmount();
    mountWithHost(CONTENT);
    expect(setStream).toHaveBeenLastCalledWith(undefined);
  });

  it("reports the onboarding titles, folded optional step included", () => {
    const setSteps = mountWithHost(kubernetesCard(SUBS, gt, { languages: [] }), {
      languages: [],
    });
    expect(setSteps.mock.lastCall![0].map((s: { title: string }) => s.title)).toEqual([
      "Quick install (recommended)",
      "Trace your applications: language libraries or eBPF",
      "See which workloads talk to each other: eBPF network flows",
      "Check Your Data",
    ]);
  });
});

describe("SetupCardRenderer — requireAll gating (VMware install step)", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  const VMWARE_SUBS = { ...SUBS, token: "acme-ingest-token-0001" };
  const step = () => wrapper.find('[data-test="ai-step-installer"]');
  const type = (id: string, v: string) =>
    wrapper.find(`[data-test="ai-input-${id}"]`).find("input").setValue(v);
  const warning = () => wrapper.find('[data-test="ai-variant-require-installer"]');

  it("blocks the command until both the vCenter address and the username are filled", async () => {
    wrapper = mount(SetupCardRenderer, {
      props: { content: vmwareCard(VMWARE_SUBS, gt), subs: VMWARE_SUBS },
      global: { plugins: [store, router], stubs: { FirstEventStatus: FirstEventStatusStub } },
      attachTo: document.body,
    });
    const blocked = () => !step().findComponent(OCodeBlock).exists() && warning().exists();

    expect(blocked()).toBe(true);
    expect(warning().text()).toContain("vCenter address and the username");

    await type("vcenter", "https://vc.example.com");
    expect(blocked()).toBe(true);

    await type("vcenter", "");
    await type("username", "ro@vsphere.local");
    expect(blocked()).toBe(true);

    await type("vcenter", "https://vc.example.com");
    expect(warning().exists()).toBe(false);
    const code = step().findComponent(OCodeBlock).props("code");
    expect(code).toContain("--vcenter 'https://vc.example.com' --username 'ro@vsphere.local'");
  });
});

describe("SetupCardRenderer — step sections", () => {
  let wrapper: VueWrapper<any>;

  afterEach(async () => {
    if (wrapper) wrapper.unmount();
    await router.push({ path: "/", query: {} });
  });

  const SECTIONED: RichCardContent = {
    provider: { id: "demo-sections", name: "Demo", tagline: "A demo.", logo: "", tone: "#000" },
    hostings: [
      { id: "self", label: "Self-hosted" },
      { id: "azure", label: "Azure" },
    ],
    setupModes: [
      { id: "auto", label: "Automatic" },
      { id: "manual", label: "Manual" },
    ],
    steps: [
      { id: "role", section: "Prepare", completeOn: "copy", code: { lang: "sql", raw: "GRANT" } },
      { id: "params", section: "Prepare", completeOn: "copy", code: { lang: "ini", raw: "x=1" } },
      {
        id: "quick",
        section: "Collector",
        mode: "auto",
        completeOn: "copy",
        code: { lang: "bash", raw: "install" },
      },
      {
        id: "run",
        section: "Collector",
        mode: "manual",
        completeOn: "copy",
        code: { lang: "bash", raw: "run" },
      },
      {
        id: "pipeline",
        section: "Azure pipeline",
        hostings: ["azure"],
        completeOn: "copy",
        code: { lang: "bash", raw: "az deployment" },
      },
      { id: "verify", section: "Verify", completeOn: "detect", detectionAnchor: true },
    ],
    detect: { streamType: "metrics", match: "keyword", streamName: "demo", filter: "" },
  };

  const mountSectioned = (content: RichCardContent = SECTIONED) =>
    mount(SetupCardRenderer, {
      props: { content, subs: SUBS },
      global: { plugins: [store, router], stubs: { FirstEventStatus: FirstEventStatusStub } },
      attachTo: document.body,
    });
  const dividers = () =>
    wrapper.findAll('[data-test^="ai-step-section-"]').map((d) => d.attributes("data-test"));
  const pickMode = async (id: string) => {
    wrapper
      .find('[data-test="ai-setup-mode-tabs"]')
      .findComponent(OToggleGroup)
      .vm.$emit("update:modelValue", id);
    await flushPromises();
  };

  it("shows one divider per run of equal sections among the visible steps", () => {
    wrapper = mountSectioned();
    expect(dividers()).toEqual([
      "ai-step-section-role",
      "ai-step-section-quick",
      "ai-step-section-verify",
    ]);
    expect(wrapper.find('[data-test="ai-step-section-quick"]').text()).toContain("Collector");
  });

  it("re-derives the dividers when the tab or the mode changes which steps are visible", async () => {
    wrapper = mountSectioned();
    await wrapper.find('[data-test="setup-card-hosting-azure"]').trigger("mousedown");
    await flushPromises();
    expect(dividers()).toEqual([
      "ai-step-section-role",
      "ai-step-section-quick",
      "ai-step-section-pipeline",
      "ai-step-section-verify",
    ]);
    await pickMode("manual");
    expect(dividers()).toEqual([
      "ai-step-section-role",
      "ai-step-section-run",
      "ai-step-section-pipeline",
      "ai-step-section-verify",
    ]);
  });

  it("renders no divider on a card whose steps declare no section", () => {
    const plain: RichCardContent = {
      ...SECTIONED,
      steps: SECTIONED.steps.map(({ section: _section, ...s }) => s),
    };
    wrapper = mountSectioned(plain);
    expect(dividers()).toEqual([]);
  });
});

describe("SetupCardRenderer — step links", () => {
  let wrapper: VueWrapper<any>;

  afterEach(async () => {
    if (wrapper) wrapper.unmount();
    vi.restoreAllMocks();
    await router.push({ path: "/", query: {} });
  });

  const LINKED: RichCardContent = {
    provider: { id: "demo-links", name: "Demo", tagline: "A demo.", logo: "", tone: "#000" },
    steps: [
      { id: "plain", title: "Plain", completeOn: "copy", code: { lang: "sh", raw: "echo" } },
      {
        id: "verify",
        title: "Verify",
        completeOn: "copy",
        code: { lang: "sh", raw: "echo" },
        pills: ["Activity"],
        links: [
          { id: "activity", label: "Activity", to: "/infra/databases/activity" },
          { id: "blocking", label: "Blocked queries", to: "/infra/databases/blocking" },
          {
            id: "filtered",
            label: "Filtered",
            to: "/infra/databases/activity",
            query: { db_system: "mysql", org_identifier: "spoofed" },
          },
        ],
      },
      {
        id: "deploy",
        title: "Deploy",
        completeOn: "copy",
        code: { lang: "sh", raw: "echo" },
        links: [{ id: "portal", label: "Deploy to Azure", href: "https://portal.example/#create" }],
      },
    ],
  };

  const mountLinked = () =>
    mount(SetupCardRenderer, {
      props: { content: LINKED, subs: SUBS },
      global: { plugins: [store, router], stubs: { FirstEventStatus: FirstEventStatusStub } },
      attachTo: document.body,
    });

  it("renders a link button per entry, ahead of inputs and code, and none on a step without links", () => {
    wrapper = mountLinked();
    const verify = wrapper.find('[data-test="ai-step-verify"]');
    const links = verify.findAll('[data-test^="ai-step-link-"]');
    expect(links.map((l) => l.attributes("data-test"))).toEqual([
      "ai-step-link-activity",
      "ai-step-link-blocking",
      "ai-step-link-filtered",
    ]);
    expect(links[0].text()).toContain("Activity");
    expect(links[0].attributes("title")).toBe("Activity");
    expect(wrapper.find('[data-test="ai-step-plain"] [data-test^="ai-step-link-"]').exists()).toBe(
      false,
    );
  });

  it("navigates to the link's path with only the org carried over from the query", async () => {
    await router.push({
      path: "/",
      query: { org_identifier: "acme", hosting: "rds", port: "5432" },
    });
    const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
    wrapper = mountLinked();
    await wrapper.find('[data-test="ai-step-link-blocking"]').trigger("click");
    expect(push).toHaveBeenCalledWith({
      path: "/infra/databases/blocking",
      query: { org_identifier: "acme" },
    });
  });

  it("merges the link's own query with the current org, and the org wins", async () => {
    await router.push({ path: "/", query: { org_identifier: "acme", hosting: "rds" } });
    const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
    wrapper = mountLinked();
    await wrapper.find('[data-test="ai-step-link-filtered"]').trigger("click");
    expect(push).toHaveBeenCalledWith({
      path: "/infra/databases/activity",
      query: { db_system: "mysql", org_identifier: "acme" },
    });
  });

  it("renders an external link as a new-tab anchor and never routes for it", async () => {
    const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
    wrapper = mountLinked();
    const link = wrapper.find('[data-test="ai-step-link-portal"]');
    expect(link.element.tagName).toBe("A");
    expect(link.attributes("href")).toBe("https://portal.example/#create");
    expect(link.attributes("target")).toBe("_blank");
    expect(link.attributes("rel")).toBe("noopener");
    await link.trigger("click");
    expect(push).not.toHaveBeenCalled();
  });
});

describe("SetupCardRenderer — code block styling", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => wrapper?.unmount());

  it("insets the step, advanced and uninstall code blocks from their border", async () => {
    const snippet = { lang: "bash", raw: "echo hi" };
    wrapper = mountCard({
      ...CONTENT,
      extras: {
        ...CONTENT.extras,
        uninstall: { label: "Uninstall", code: snippet },
      },
    });
    for (const id of ["ai-advanced-accordion", "ai-uninstall-accordion"]) {
      await wrapper.find(`[data-test="${id}"] button`).trigger("click");
    }
    const blocks = wrapper.findAllComponents(OCodeBlock);
    expect(blocks).toHaveLength(3);
    expect(blocks.every((block) => block.props("inset"))).toBe(true);
  });

  it("limits the inline code chip to code outside a pre", () => {
    // An unscoped rule ties with OCodeBlock's own reset, so its padding shifts the first line.
    const selectors = rendererSource.match(/:deep\([^{,]*\bcode\)/g) ?? [];
    expect(selectors).toHaveLength(3);
    expect(new Set(selectors)).toEqual(new Set([":deep(:not(pre) > code)"]));
  });
});
