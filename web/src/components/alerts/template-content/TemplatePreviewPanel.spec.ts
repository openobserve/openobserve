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

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createStore } from "vuex";
import i18n from "@/locales";
import TemplatePreviewPanel from "./TemplatePreviewPanel.vue";
import templateService from "@/services/alert_templates";
import destinationService from "@/services/alert_destination";
import { dismissAll, toastRecords } from "@/lib/feedback/Toast/useToast";
import { emptyContentSpec } from "./contentSpec";
import type { NotificationKind } from "@/utils/alerts/notificationKinds";

function makeStore() {
  return createStore({
    state: { selectedOrganization: { identifier: "test-org" } },
  });
}

function makePreviewResponse(overrides: Record<string, any> = {}) {
  return {
    data: {
      payload: { text: "hello" },
      preview_model: {
        title: "Alert fired",
        body_html: "<p>body</p>",
        fields: [{ label: "Stream", value: "default" }],
        links: [{ label: "View alert", url: "https://example.com" }],
        color: "#ff0000",
        severity: null,
        footer: null,
        chart_placeholder: null,
      },
      unknown_variables: [],
      ...overrides,
    },
  };
}

async function mountPanel(spec = emptyContentSpec()) {
  const w = mount(TemplatePreviewPanel, {
    props: { spec },
    global: {
      plugins: [i18n, makeStore()],
    },
  });
  await flushPromises();
  return w;
}

describe("TemplatePreviewPanel", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("debounces two spec mutations within 300ms into one preview request", async () => {
    const previewSpy = vi
      .spyOn(templateService, "preview")
      .mockResolvedValue(makePreviewResponse() as any);

    const spec = emptyContentSpec();
    const w = mount(TemplatePreviewPanel, {
      props: { spec },
      global: { plugins: [i18n, makeStore()] },
    });

    // Let the initial mount's immediate-watch call resolve first.
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    previewSpy.mockClear();

    // Two mutations 100ms apart, both inside one 300ms debounce window —
    // must collapse into exactly one request.
    await w.setProps({ spec: { ...spec, title: "a" } });
    await vi.advanceTimersByTimeAsync(100);
    await w.setProps({ spec: { ...spec, title: "ab" } });
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    expect(previewSpy).toHaveBeenCalledTimes(1);
  });

  it("starts on Critical so the sample Level is never blank", async () => {
    const previewSpy = vi
      .spyOn(templateService, "preview")
      .mockResolvedValue(makePreviewResponse() as any);

    await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    expect(previewSpy).toHaveBeenCalled();
    const call = previewSpy.mock.calls[0][0] as any;
    expect(call.data.severity).toBe("critical");
  });

  it("sends Single-level by name, because a missing severity means Critical", async () => {
    const previewSpy = vi
      .spyOn(templateService, "preview")
      .mockResolvedValue(makePreviewResponse() as any);

    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    previewSpy.mockClear();

    // Drive the internal severity ref directly via defineExpose (OSelect
    // interaction is exercised elsewhere; this isolates the mapping logic).
    (w.vm as any).severity = "single_level";
    await flushPromises();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    expect(previewSpy).toHaveBeenCalled();
    const call = previewSpy.mock.calls[0][0] as any;
    expect(call.data.severity).toBe("single_level");
  });

  it("renders the raw payload tab as pretty-printed JSON", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(makePreviewResponse() as any);

    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    (w.vm as any).view = "raw";
    await flushPromises();

    const raw = w.find('[data-test="template-preview-panel-raw-json"]');
    expect(raw.exists()).toBe(true);
    expect(raw.text()).toContain('"text": "hello"');
  });

  it("renders the unknown-variables warning chip when non-empty", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse({ unknown_variables: ["foo_bar"] }) as any,
    );

    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    const chip = w.find('[data-test="template-preview-panel-unknown-variables-chip"]');
    expect(chip.exists()).toBe(true);
    expect(chip.text()).toContain("foo_bar");
  });

  it("names the variables that render empty for the previewed kind", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse({ empty_variables: ["alert_operator", "alert_threshold"] }) as any,
    );

    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    const chip = w.find('[data-test="template-preview-panel-empty-variables-chip"]');
    expect(chip.text()).toBe(
      "2 variables in the title or body are empty for Alert: alert_operator, alert_threshold.",
    );
    expect(w.find('[data-test="template-preview-panel-empty-variables-toggle"]').exists()).toBe(
      false,
    );
  });

  it("shortens seven empty variables to two names and a count, and Show all lists every name", async () => {
    const names = ["v1", "v2", "v3", "v4", "v5", "v6", "v7"];
    vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse({ empty_variables: names }) as any,
    );
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    const chip = () => w.find('[data-test="template-preview-panel-empty-variables-chip"]');
    const toggle = () => w.find('[data-test="template-preview-panel-empty-variables-toggle"]');
    expect(chip().text()).toBe(
      "7 variables in the title or body are empty for Alert: v1, v2 and 5 more.",
    );
    expect(toggle().text()).toBe("Show all");

    await toggle().trigger("click");
    expect(chip().text()).toBe(
      `7 variables in the title or body are empty for Alert: ${names.join(", ")}.`,
    );
    expect(toggle().text()).toBe("Show less");
  });

  it("names the previewed channel on the card, so switching Channel is visibly acknowledged", async () => {
    // The backend returns an IDENTICAL preview_model for every channel — only
    // `payload` differs. Without this badge the card does not change at all
    // when Channel changes, and the control looks broken. Reported from the
    // live UI: "the preview doesnt change when I change channel".
    vi.spyOn(templateService, "preview").mockResolvedValue(makePreviewResponse() as any);

    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    const badge = w.find('[data-test="template-preview-panel-channel-badge"]');
    expect(badge.exists()).toBe(true);
    const slackLabel = badge.text();
    expect(slackLabel.length).toBeGreaterThan(0);

    // Switch to webhook: the badge must follow, and the caption must change to
    // the machine-consumer wording.
    const before = w.find('[data-test="template-preview-panel-fidelity-note"]').text();
    (w.vm as any).channel = "webhook";
    await flushPromises();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    expect(w.find('[data-test="template-preview-panel-channel-badge"]').text()).not.toBe(
      slackLabel,
    );
    expect(w.find('[data-test="template-preview-panel-fidelity-note"]').text()).not.toBe(before);
  });

  it("does not render an unknown-variables chip when the list is empty", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(makePreviewResponse() as any);

    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    expect(w.find('[data-test="template-preview-panel-unknown-variables-warning"]').exists()).toBe(
      false,
    );
  });

  it("sanitizes body_html with DOMPurify before v-html — strips a <script> tag", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse({
        preview_model: {
          title: "Alert fired",
          body_html: "<p>hello</p><script>window.__pwned = true;</script>",
          fields: [],
          links: [],
          color: "#ff0000",
          severity: null,
          footer: null,
          chart_placeholder: null,
        },
      }) as any,
    );

    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    const body = w.find('[data-test="template-preview-panel-body"]');
    expect(body.exists()).toBe(true);
    expect(body.html()).not.toContain("<script");
    expect(body.html()).toContain("hello");
  });

  it("renders the default alert-URL link (footer) as a labeled button, not plain text", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse({
        preview_model: {
          title: "Alert fired",
          body_html: "<p>body</p>",
          fields: [],
          links: [],
          color: "#ff0000",
          severity: null,
          footer: "https://o2.example/short/abc",
          chart_placeholder: null,
        },
      }) as any,
    );

    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    // Old behavior rendered `footer` as bare text
    // (`template-preview-panel-footer`) — every real channel shows the
    // default alert-URL link as a styled button, so the preview must match.
    expect(w.find('[data-test="template-preview-panel-footer"]').exists()).toBe(false);
    const button = w.find('[data-test="template-preview-panel-default-link"]');
    expect(button.exists()).toBe(true);
    expect(button.text()).toBe("View in OpenObserve");
  });

  it("shows the server's data label, then the object button, after the authored links", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse({
        preview_model: {
          title: "Alert fired",
          body_html: "<p>body</p>",
          fields: [],
          links: [{ label: "Runbook", url: "https://wiki/rb" }],
          color: "#ff0000",
          severity: null,
          footer: "https://o2.example/short/abc",
          footer_label: "View logs",
          detail: { label: "Open alert", url: "https://o2.example/web/alerts/detail/a1" },
          chart_placeholder: false,
        },
      }) as any,
    );
    const open = vi.spyOn(window, "open").mockReturnValue(null);

    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    const row = w.find('[data-test="template-preview-panel-links"]');
    const labels = row.findAll("button").map((b) => b.text());
    expect(labels).toEqual(["Runbook", "View logs", "Open alert"]);
    await w.find('[data-test="template-preview-panel-detail-link"]').trigger("click");
    expect(open).toHaveBeenCalledWith(
      "https://o2.example/web/alerts/detail/a1",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("shows one system button when the kind has no object button", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse({
        preview_model: {
          title: "Downtime started",
          body_html: "",
          fields: [],
          links: [],
          color: "#ff0000",
          severity: null,
          footer: "https://o2.example/web/downtimes/d1",
          footer_label: "Open downtime",
          detail: null,
          chart_placeholder: false,
        },
      }) as any,
    );
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(w.find('[data-test="template-preview-panel-default-link"]').text()).toBe(
      "Open downtime",
    );
    expect(w.find('[data-test="template-preview-panel-detail-link"]').exists()).toBe(false);
  });

  it("names the authored links that Slack puts under the buttons", async () => {
    const links = ["A", "B", "C", "D"].map((l) => ({ label: l, url: `https://x/${l}` }));
    vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse({
        payload: {
          blocks: [
            {
              type: "actions",
              elements: ["A", "B", "C"].map((l) => ({ type: "button", url: `https://x/${l}` })),
            },
            { type: "context", elements: [{ type: "mrkdwn", text: "<https://x/D|D>" }] },
          ],
        },
        preview_model: {
          title: "Alert fired",
          body_html: "",
          fields: [],
          links,
          color: "#ff0000",
          severity: null,
          footer: "https://o2.example/short/abc",
          footer_label: "View logs",
          detail: { label: "Open alert", url: "https://o2.example/web/alerts/detail/a1" },
          chart_placeholder: false,
        },
      }) as any,
    );
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    const note = w.find('[data-test="template-preview-panel-slack-hidden-links"]');
    expect(note.exists()).toBe(true);
    expect(note.text()).toBe("1 link is not shown as a button: D");
  });

  it("reads the buttons of a Slack body sent as colored attachments", async () => {
    const links = ["A", "B", "C", "D"].map((l) => ({ label: l, url: `https://x/${l}` }));
    vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse({
        payload: {
          attachments: [
            { color: "#E01E5A", blocks: [{ type: "section" }] },
            {
              color: "#E01E5A",
              blocks: [
                {
                  type: "actions",
                  elements: ["A", "B", "C"].map((l) => ({ type: "button", url: `https://x/${l}` })),
                },
              ],
            },
          ],
        },
        preview_model: {
          title: "Alert fired",
          body_html: "",
          fields: [],
          links,
          color: "#E01E5A",
          severity: null,
          footer: "",
          footer_label: "",
          detail: null,
          chart_placeholder: false,
        },
      }) as any,
    );
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    const note = w.find('[data-test="template-preview-panel-slack-hidden-links"]');
    expect(note.text()).toBe("1 link is not shown as a button: D");
  });

  it("names an overflow link that repeats the data button URL", async () => {
    const links = ["A", "B", "C"].map((l) => ({ label: l, url: `https://x/${l}` }));
    links.push({ label: "Mine", url: "https://o2.example/short/abc" });
    vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse({
        payload: {
          blocks: [
            {
              type: "actions",
              elements: [
                ...links.slice(0, 3).map((l) => l.url),
                "https://o2.example/short/abc",
              ].map((url) => ({ type: "button", url })),
            },
          ],
        },
        preview_model: {
          title: "Alert fired",
          body_html: "",
          fields: [],
          links,
          color: "#ff0000",
          severity: null,
          footer: "https://o2.example/short/abc",
          footer_label: "View logs",
          detail: null,
          chart_placeholder: false,
        },
      }) as any,
    );
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(w.find('[data-test="template-preview-panel-slack-hidden-links"]').text()).toBe(
      "1 link is not shown as a button: Mine",
    );
  });

  it("names an overflow link that repeats the URL of a shown button", async () => {
    const links = [
      { label: "A", url: "https://x/A" },
      { label: "B", url: "https://x/B" },
      { label: "C", url: "https://x/C" },
      { label: "Again", url: "https://x/A" },
    ];
    vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse({
        payload: {
          blocks: [
            {
              type: "actions",
              elements: ["A", "B", "C"].map((l) => ({ type: "button", url: `https://x/${l}` })),
            },
          ],
        },
        preview_model: {
          title: "Alert fired",
          body_html: "",
          fields: [],
          links,
          color: "#ff0000",
          severity: null,
          footer: null,
          chart_placeholder: false,
        },
      }) as any,
    );
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(w.find('[data-test="template-preview-panel-slack-hidden-links"]').text()).toBe(
      "1 link is not shown as a button: Again",
    );
  });

  it("does not name a link whose padded URL the Slack message shows as a button", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse({
        payload: {
          blocks: [
            {
              type: "actions",
              elements: [{ type: "button", url: "https://wiki.example/runbook" }],
            },
          ],
        },
        preview_model: {
          title: "Alert fired",
          body_html: "",
          fields: [],
          links: [{ label: "Runbook", url: " https://wiki.example/runbook " }],
          color: "#ff0000",
          severity: null,
          footer: null,
          chart_placeholder: false,
        },
      }) as any,
    );
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(w.find('[data-test="template-preview-panel-slack-hidden-links"]').exists()).toBe(false);
  });

  it("puts Channel first, Severity next and Preview as last in the preview row", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(makePreviewResponse() as any);
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    const selects = w
      .find('[data-test="template-preview-panel-channel-select"]')
      .element.parentElement!.querySelectorAll(":scope > [data-test]");
    expect(Array.from(selects).map((el) => el.getAttribute("data-test"))).toEqual([
      "template-preview-panel-channel-select",
      "template-preview-panel-severity-select",
      "template-preview-panel-kind-select",
    ]);
    const labels = w
      .findAllComponents({ name: "OSelect" })
      .slice(0, 3)
      .map((c) => c.props("label"));
    expect(labels).toEqual(["Channel", "Severity", "Preview as"]);
    expect(
      (
        w
          .find('[data-test="template-preview-panel-channel-select"]')
          .findComponent({ name: "OSelect" })
          .props("options") as any[]
      ).length,
    ).toBe(10);
  });

  it("previews as the initial kind and sends kind on each request", async () => {
    const previewSpy = vi
      .spyOn(templateService, "preview")
      .mockResolvedValue(makePreviewResponse() as any);
    const w = mount(TemplatePreviewPanel, {
      props: { spec: emptyContentSpec(), initialKind: "incident" },
      global: { plugins: [i18n, makeStore()] },
    });
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    const kindSelect = w
      .find('[data-test="template-preview-panel-kind-select"]')
      .findComponent({ name: "OSelect" });
    expect(previewSpy.mock.calls.at(-1)?.[0].data.kind).toBe("incident");

    await kindSelect.vm.$emit("update:modelValue", "anomaly");
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(previewSpy.mock.calls.at(-1)?.[0].data.kind).toBe("anomaly");
  });

  it.each([false, true])(
    "lists all six kinds when limited is %s, with its hint",
    async (limited) => {
      vi.spyOn(templateService, "preview").mockResolvedValue(makePreviewResponse() as any);
      const limitedKinds: NotificationKind[] = limited ? ["synthetics", "downtime"] : [];
      const w = mount(TemplatePreviewPanel, {
        props: { spec: emptyContentSpec(), limitedKinds },
        global: { plugins: [i18n, makeStore()] },
      });
      await flushPromises();

      const kindSelect = w
        .find('[data-test="template-preview-panel-kind-select"]')
        .findComponent({ name: "OSelect" });
      expect((kindSelect.props("options") as any[]).map((o) => o.value)).toEqual([
        "alert",
        "incident",
        "anomaly",
        "synthetics",
        "downtime",
        "on_call",
      ]);
      const hint = w.find('[data-test="template-preview-panel-preview-as-hint"]').text();
      expect(hint).toBe(
        limited
          ? '"Preview as" only changes the sample data. See the note on the left for the kinds that use this template.'
          : 'This template is used for every kind. "Preview as" only changes the sample data.',
      );
    },
  );

  it("marks the kinds a limited template never serves and notes the chosen one", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(makePreviewResponse() as any);
    const w = mount(TemplatePreviewPanel, {
      props: { spec: emptyContentSpec(), limitedKinds: ["synthetics", "downtime"] },
      global: { plugins: [i18n, makeStore()] },
    });
    await flushPromises();
    const kindSelect = w
      .find('[data-test="template-preview-panel-kind-select"]')
      .findComponent({ name: "OSelect" });
    const note = () => w.find('[data-test="template-preview-panel-kind-not-used-note"]');

    // Every kind stays selectable; alerts always use the destination template.
    expect((kindSelect.props("options") as any[]).map((o) => String(o.label))).toEqual([
      "Alert",
      "Incident · not used",
      "Anomaly · not used",
      "Synthetics",
      "Downtime",
      "On-call · not used",
    ]);
    expect(note().exists()).toBe(false);

    for (const kind of ["incident", "anomaly", "on_call"]) {
      await kindSelect.vm.$emit("update:modelValue", kind);
      expect(note().exists()).toBe(true);
    }
    expect(note().text()).toBe(
      "On-call messages on these destinations do not use this template. They use prebuilt_default unless an override is set.",
    );
    for (const kind of ["synthetics", "downtime", "alert"]) {
      await kindSelect.vm.$emit("update:modelValue", kind);
      expect(note().exists()).toBe(false);
    }
  });

  it("marks no kind when the template serves every kind", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(makePreviewResponse() as any);
    const w = await mountPanel();
    const kindSelect = w
      .find('[data-test="template-preview-panel-kind-select"]')
      .findComponent({ name: "OSelect" });
    expect(
      (kindSelect.props("options") as any[]).some((o) => String(o.label).includes("not used")),
    ).toBe(false);
    await kindSelect.vm.$emit("update:modelValue", "anomaly");
    expect(w.find('[data-test="template-preview-panel-kind-not-used-note"]').exists()).toBe(false);
  });

  it("heads the section Playground, says nothing is sent, and keeps Send test in it", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(makePreviewResponse() as any);
    const w = await mountPanel();

    expect(w.find('[data-test="template-preview-panel-playground-heading"]').text()).toBe(
      "Playground",
    );
    expect(w.find('[data-test="template-preview-panel-playground-help"]').text()).toBe(
      "Nothing here is sent.",
    );
    expect(w.find('[data-test="template-preview-panel-test-send-btn"]').exists()).toBe(true);
  });

  it("says beside Send test that a test send uses a fixed sample, not the chosen severity", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(makePreviewResponse() as any);
    const w = await mountPanel();

    expect(w.find('[data-test="template-preview-panel-test-send-note"]').text()).toBe(
      "Test sends use a fixed sample.",
    );
  });

  it("opens on Alert when the template applies to every kind and follows each Kind change", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(makePreviewResponse() as any);
    const w = await mountPanel();
    expect((w.vm as any).previewKind).toBe("alert");

    const kindSelect = w
      .find('[data-test="template-preview-panel-kind-select"]')
      .findComponent({ name: "OSelect" });
    expect((kindSelect.props("options") as any[]).length).toBe(6);
    await kindSelect.vm.$emit("update:modelValue", "downtime");
    expect((w.vm as any).previewKind).toBe("downtime");
  });

  it("opens on the initial kind and follows a later initial kind", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(makePreviewResponse() as any);
    const w = mount(TemplatePreviewPanel, {
      props: { spec: emptyContentSpec(), initialKind: "synthetics" },
      global: { plugins: [i18n, makeStore()] },
    });
    await flushPromises();
    expect((w.vm as any).previewKind).toBe("synthetics");

    await w.setProps({ initialKind: "downtime" });
    expect((w.vm as any).previewKind).toBe("downtime");
  });

  it("names the blank variables of the kind picked in the playground", async () => {
    vi.spyOn(templateService, "preview").mockImplementation(
      async (args: any) =>
        makePreviewResponse({
          empty_variables: args.data.kind === "anomaly" ? ["alert_threshold"] : [],
        }) as any,
    );
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(w.find('[data-test="template-preview-panel-empty-variables-chip"]').exists()).toBe(
      false,
    );

    await w
      .find('[data-test="template-preview-panel-kind-select"]')
      .findComponent({ name: "OSelect" })
      .vm.$emit("update:modelValue", "anomaly");
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(w.find('[data-test="template-preview-panel-empty-variables-chip"]').text()).toBe(
      "1 variable in the title or body is empty for Anomaly: alert_threshold.",
    );
  });

  it("keeps the last good preview and shows a banner when a request fails", async () => {
    const previewSpy = vi
      .spyOn(templateService, "preview")
      .mockResolvedValueOnce(makePreviewResponse() as any)
      .mockRejectedValueOnce({ response: { status: 500, data: { message: "boom" } } });
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(w.find('[data-test="template-preview-panel-body"]').exists()).toBe(true);

    await w.setProps({ spec: { ...emptyContentSpec(), title: "changed" } });
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    expect(previewSpy).toHaveBeenCalledTimes(2);
    expect(w.find('[data-test="template-preview-panel-error"]').text()).toContain("boom");
    expect(w.find('[data-test="template-preview-panel-body"]').exists()).toBe(true);
  });

  it("shows the permission text and hides test send on 403", async () => {
    vi.spyOn(templateService, "preview").mockRejectedValue({ response: { status: 403 } });
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(w.find('[data-test="template-preview-panel-forbidden"]').exists()).toBe(true);
    expect(w.find('[data-test="template-preview-panel-test-send-btn"]').exists()).toBe(false);
  });

  const rowsModel = (extra: Record<string, unknown>) => ({
    preview_model: {
      title: "Alert fired",
      body_html: "<p>body</p>",
      fields: [],
      links: [],
      color: "#ff0000",
      severity: "critical",
      footer: null,
      chart_placeholder: false,
      rows: [
        [
          { label: "host", value: "web-1" },
          { label: "cpu", value: "92.5" },
        ],
        [
          { label: "host", value: "web-2" },
          { label: "cpu", value: "88.1" },
        ],
      ],
      row_lines: null,
      ...extra,
    },
  });

  it("lists the sample rows the real message adds", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse(rowsModel({})) as any,
    );
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    const rows = w.get('[data-test="template-preview-panel-rows"]').text();
    expect(rows).toContain("host");
    expect(rows).toContain("web-1");
    expect(rows).toContain("88.1");
  });

  it("shows the template's row lines instead of the columns when it formats rows", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse(rowsModel({ row_lines: ["web-1 at 92.5", "web-2 at 88.1"] })) as any,
    );
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(w.get('[data-test="template-preview-panel-row-lines"]').text()).toContain(
      "web-1 at 92.5",
    );
    expect(w.find('[data-test="template-preview-panel-rows"]').exists()).toBe(false);
  });

  it("keeps the rows out when the template formats them to no lines", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse(rowsModel({ row_lines: [] })) as any,
    );
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(w.find('[data-test="template-preview-panel-rows"]').exists()).toBe(false);
    expect(w.find('[data-test="template-preview-panel-row-lines"]').exists()).toBe(false);
  });

  it("drops the typography backticks around inline code in the body", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(makePreviewResponse() as any);
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    const body = w.get('[data-test="template-preview-panel-body"]');
    expect(body.classes()).toContain("prose-code:before:content-none");
    expect(body.classes()).toContain("prose-code:after:content-none");
  });

  it("shows the server's wait time when a test send is rate limited", async () => {
    dismissAll();
    vi.spyOn(templateService, "preview").mockResolvedValue(makePreviewResponse() as any);
    vi.spyOn(destinationService, "testSend").mockRejectedValue({
      response: {
        status: 429,
        data: { message: "Too many test-sends — try again in 41s (limit: 6/min)" },
      },
    });
    const w = await mountPanel();
    (w.vm as any).selectedDestination = "slack";
    await (w.vm as any).runTestSend();
    await flushPromises();
    const error = toastRecords.find((r) => r.variant === "error");
    expect(String(error?.message)).toContain("try again in 41s");
    dismissAll();
  });

  it("shows the empty-variable note as gray text, not an amber chip", async () => {
    vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse({ empty_variables: ["check_name"] }) as any,
    );
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    const note = w.find('[data-test="template-preview-panel-empty-variables-chip"]');
    expect(note.classes()).toContain("text-text-secondary");
    expect(note.findComponent({ name: "OTag" }).exists()).toBe(false);
  });

  it.each([
    ["slack", true],
    ["teams_adaptivecard", false],
    ["email", false],
  ])("draws the color bar on the %s card: %s", async (channel, bar) => {
    vi.spyOn(templateService, "preview").mockResolvedValue(makePreviewResponse() as any);
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    (w.vm as any).channel = channel;
    await flushPromises();
    const style = (
      w.find('[data-test="template-preview-panel-visual-card"]').element as HTMLElement
    ).style;
    const color = (w.vm as any).previewModel.color;
    expect(color).toBeTruthy();
    const card = w.find('[data-test="template-preview-panel-visual-card"]');
    expect(card.classes().includes("border-s-4")).toBe(bar);
    expect(style.borderInlineStartColor !== "").toBe(bar);
  });

  it("emits the variable samples, or null from an older server, and each Preview as kind", async () => {
    const preview = vi.spyOn(templateService, "preview").mockResolvedValue(
      makePreviewResponse({
        variable_samples: { alert_name: "Sample CPU alert" },
        variable_samples_by_kind: { anomaly: { alert_name: "a" } },
      }) as any,
    );
    const w = await mountPanel();
    expect(w.emitted("variable-samples-by-kind")?.[0]).toEqual([null]);
    // A fresh panel first clears samples a parent kept from an earlier mount.
    expect(w.emitted("variable-samples")?.[0]).toEqual([null]);
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(w.emitted("variable-samples")?.at(-1)).toEqual([{ alert_name: "Sample CPU alert" }]);
    expect(w.emitted("variable-samples-by-kind")?.at(-1)).toEqual([
      { anomaly: { alert_name: "a" } },
    ]);
    expect(w.emitted("kind-change")).toEqual([["alert"]]);

    preview.mockResolvedValue(makePreviewResponse() as any);
    const kindSelect = w
      .find('[data-test="template-preview-panel-kind-select"]')
      .findComponent({ name: "OSelect" });
    await kindSelect.vm.$emit("update:modelValue", "anomaly");
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(w.emitted("kind-change")?.at(-1)).toEqual(["anomaly"]);
    expect(w.emitted("variable-samples")?.at(-1)).toEqual([null]);
  });

  it("ignores a preview of the last kind that answers after Preview as changed", async () => {
    let answer: (v: unknown) => void = () => {};
    const preview = vi
      .spyOn(templateService, "preview")
      .mockResolvedValue(makePreviewResponse({ variable_samples: { a: "1" } }) as any);
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    preview.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)) as any);
    (w.vm as any).channel = "email";
    await vi.advanceTimersByTimeAsync(300);
    const kindSelect = w
      .find('[data-test="template-preview-panel-kind-select"]')
      .findComponent({ name: "OSelect" });
    preview.mockRejectedValue(new Error("boom"));
    await kindSelect.vm.$emit("update:modelValue", "synthetics");
    answer(makePreviewResponse({ variable_samples: { a: "stale" } }));
    await flushPromises();
    expect(w.emitted("variable-samples")?.at(-1)).toEqual([null]);
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(w.emitted("variable-samples")?.at(-1)).toEqual([null]);
  });

  it("drops the last kind's samples when Preview as changes, also if the new preview fails", async () => {
    const preview = vi
      .spyOn(templateService, "preview")
      .mockResolvedValue(makePreviewResponse({ variable_samples: { a: "1" } }) as any);
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(w.emitted("variable-samples")?.at(-1)).toEqual([{ a: "1" }]);

    preview.mockRejectedValue(new Error("boom"));
    const kindSelect = w
      .find('[data-test="template-preview-panel-kind-select"]')
      .findComponent({ name: "OSelect" });
    await kindSelect.vm.$emit("update:modelValue", "synthetics");
    expect(w.emitted("variable-samples")?.at(-1)).toEqual([null]);
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(w.emitted("variable-samples")?.at(-1)).toEqual([null]);
  });

  it("hides the empty-variable note of the last kind until the new kind's preview answers", async () => {
    const preview = vi
      .spyOn(templateService, "preview")
      .mockResolvedValue(makePreviewResponse({ empty_variables: ["check_name"] }) as any);
    const w = await mountPanel();
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    const note = () => w.find('[data-test="template-preview-panel-empty-variables-chip"]');
    expect(note().exists()).toBe(true);

    preview.mockRejectedValue(new Error("boom"));
    const kindSelect = w
      .find('[data-test="template-preview-panel-kind-select"]')
      .findComponent({ name: "OSelect" });
    await kindSelect.vm.$emit("update:modelValue", "synthetics");
    expect(note().exists()).toBe(false);
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(note().exists()).toBe(false);
  });
});
