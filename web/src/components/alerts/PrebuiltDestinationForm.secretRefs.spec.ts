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

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { z } from "zod";

import i18n from "@/locales";
import secrets from "@/services/secrets";
import { createTestQueryClient, withQueryClient } from "@/test/unit/helpers/queryClient";
import store from "@/test/unit/helpers/store";
import { secretItem } from "@/views/Secrets/secretStore.fixtures";
import PrebuiltDestinationForm from "@/components/alerts/PrebuiltDestinationForm.vue";
import { prebuiltDestinationDefaults } from "@/components/alerts/PrebuiltDestinationForm.schema";
import SecretPicker from "@/components/secrets/SecretPicker.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import { isValidSlackWebhookUrl } from "@/utils/prebuilt-templates/slack";
import { discordConfig } from "@/utils/prebuilt-templates/discord";
import { pagerdutyConfig } from "@/utils/prebuilt-templates/pagerduty";

vi.mock("@/aws-exports", () => ({ default: { isCloud: "false", isEnterprise: "true" } }));
vi.mock("@/services/secrets", () => ({ default: { list: vi.fn(), create: vi.fn() } }));

const api = vi.mocked(secrets);
const q = (id: string) => document.querySelector<HTMLElement>(`[data-test="${id}"]`);
const pickers = () => document.querySelectorAll('[data-test$="-picker-btn"]');
let mounted: VueWrapper[] = [];

const Host = defineComponent({
  name: "Host",
  props: {
    destinationType: { type: String, required: true },
    credentials: { type: Object, default: () => ({}) },
  },
  setup(props) {
    const form = useOForm<Record<string, unknown>>({
      defaultValues: {
        name: "ops",
        credentials: prebuiltDestinationDefaults(
          props.destinationType,
          props.credentials as Record<string, unknown>,
        ),
      },
      schema: z.object({ credentials: z.record(z.string(), z.unknown()) }).passthrough(),
      onSubmit: () => {},
    });
    return { form };
  },
  render() {
    return h(OForm, { form: this.form, id: "host" }, () => [
      h(PrebuiltDestinationForm, { destinationType: this.destinationType, hideActions: true }),
    ]);
  },
});

function render(destinationType: string, credentials: Record<string, unknown> = {}) {
  const wrapper = mount(Host, {
    props: { destinationType, credentials },
    global: { plugins: [i18n, store, withQueryClient(createTestQueryClient())] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

const credential = (w: VueWrapper, key: string) =>
  (w.vm as unknown as { form: { state: { values: { credentials: Record<string, unknown> } } } })
    .form.state.values.credentials[key];

async function pick(w: VueWrapper, name: string) {
  const picker = w.findComponent(SecretPicker);
  (picker.vm as unknown as { open: boolean }).open = true;
  await flushPromises();
  const row = [
    ...document.querySelectorAll<HTMLElement>('[data-test$="-picker-row-' + name + '"]'),
  ];
  row[0].click();
  await flushPromises();
}

describe("PrebuiltDestinationForm secret refs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.list.mockResolvedValue({
      data: {
        secrets: [
          secretItem({ id: "a", name: "hook_token" }),
          secretItem({ id: "b", name: "pd_key" }),
        ],
      },
    } as never);
  });
  afterEach(() => {
    mounted.forEach((w) => w.unmount());
    mounted = [];
    document.body.innerHTML = "";
  });

  it("keeps the Slack webhook masked and offers the picker beside it", () => {
    render("slack");
    expect(q("slack-webhook-url-input")?.querySelector("input")?.getAttribute("type")).toBe(
      "password",
    );
    expect(q("slack-webhook-url-input-picker-btn")).not.toBeNull();
  });

  it("saves a picked Slack token as a ref in the path and shows it as text", async () => {
    const w = render("slack", { webhookUrl: "https://hooks.slack.com/services/T0/B0/" });
    await pick(w, "hook_token");
    const url = credential(w, "webhookUrl");
    expect(url).toBe("https://hooks.slack.com/services/T0/B0/{{secrets.HOOK_TOKEN}}");
    expect(isValidSlackWebhookUrl(String(url))).toBe(true);
    expect(q("slack-webhook-url-input-token-HOOK_TOKEN")).not.toBeNull();
    expect(q("slack-webhook-url-input")?.querySelector("input")?.getAttribute("type")).toBe("text");
  });

  it("shows a saved Slack ref as text without a reveal click", async () => {
    render("slack", {
      webhookUrl: "https://hooks.slack.com/services/T0/B0/{{secrets.hook_token}}",
    });
    await flushPromises();
    expect(q("slack-webhook-url-input-token-hook_token")).not.toBeNull();
  });

  it.each([
    ["discord", "https://discord.com/api/webhooks/1/"],
    ["msteams", "https://example.webhook.office.com/webhookb2/"],
  ])("saves a %s webhook ref as {{secrets.NAME}}", async (type, url) => {
    const w = render(type, { webhookUrl: url });
    expect(q(`${type}-webhook-url-input-picker-btn`)).not.toBeNull();
    await pick(w, "hook_token");
    expect(credential(w, "webhookUrl")).toBe(`${url}{{secrets.HOOK_TOKEN}}`);
  });

  it("accepts a Discord URL whose token is a ref", () => {
    const validate = discordConfig.credentialFields.find((f) => f.key === "webhookUrl")!.validator!;
    expect(validate("https://discord.com/api/webhooks/1/{{secrets.hook_token}}")).toBe(true);
  });

  it("replaces the whole PagerDuty routing key with the ref and names the secret", async () => {
    const w = render("pagerduty", { integrationKey: "a".repeat(32) });
    const input = () => q("pagerduty-integration-key-input")?.querySelector("input");
    expect(input()?.getAttribute("type")).toBe("password");
    await pick(w, "pd_key");
    expect(credential(w, "integrationKey")).toBe("{{secrets.PD_KEY}}");
    expect(input()?.getAttribute("type")).toBe("text");
    expect(document.body.textContent).toContain("Uses PD_KEY.");
    const validate = pagerdutyConfig.credentialFields.find(
      (f) => f.key === "integrationKey",
    )!.validator!;
    expect(validate("{{secrets.pd_key}}")).toBe(true);
  });

  it.each(["opsgenie", "jira"])("offers no picker on %s, whose URL can't hold a ref", (type) => {
    render(type);
    expect(pickers()).toHaveLength(0);
  });

  it.each([
    ["password", { authMethod: "basic", password: "typed" }, "servicenow-password-input"],
    ["apiKeySecret", { authMethod: "api_key" }, "servicenow-api-key-input"],
  ])("replaces the whole ServiceNow %s with the picked ref", async (key, credentials, field) => {
    const instanceUrl = "https://acme.service-now.com/api/now/table/incident";
    const w = render("servicenow", { instanceUrl, ...credentials });
    expect(pickers()).toHaveLength(1);
    expect(q(field)?.querySelector("input")?.getAttribute("type")).toBe("password");
    const picker = w.findComponent(SecretPicker);
    expect(picker.props("destinationUrl")).toBe(instanceUrl);
    expect(picker.props("suggestedName")).toBe(key === "password" ? "OPS_PASSWORD" : "OPS_API_KEY");
    await pick(w, "pd_key");
    expect(credential(w, key)).toBe("{{secrets.PD_KEY}}");
    expect(q(field)?.querySelector("input")?.getAttribute("type")).toBe("text");
    expect(document.body.textContent).toContain("Uses PD_KEY.");
  });

  it("keeps the Slack reveal toggle a single field that switches type in place", async () => {
    render("slack", { webhookUrl: "https://hooks.slack.com/services/T0/B0/x" });
    const field = q("slack-webhook-url-input")?.querySelector("input");
    q("slack-webhook-toggle-visibility")?.click();
    await flushPromises();
    expect(q("slack-webhook-url-input")?.querySelector("input")).toBe(field);
    expect(field?.getAttribute("type")).toBe("text");
  });
});
