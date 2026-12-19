// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { ref } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OForm from "@/lib/forms/Form/OForm.vue";
import { queryClient as appQueryClient } from "@/composables/query/queryClient";
import { pipelineKeys } from "@/services/pipelines.querykeys";
import SplitMixedStreamDialog from "./SplitMixedStreamDialog.vue";
import {
  buildSplitPipelinePayload,
  defaultSplitTargetStream,
  mixedSignalsMetrics,
  normalizeStreamName,
} from "./advisorSplitPipeline";

const { getPipelines, createPipeline, nameList, routerPush, toastSpy } = vi.hoisted(() => ({
  getPipelines: vi.fn(),
  createPipeline: vi.fn(),
  nameList: vi.fn(),
  routerPush: vi.fn(),
  toastSpy: vi.fn(),
}));

vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({ push: routerPush }),
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: toastSpy,
}));
vi.mock("@/services/pipelines", () => ({
  default: {
    getPipelines,
    createPipeline,
  },
}));
vi.mock("@/services/stream", () => ({
  default: {
    nameList,
  },
}));

const BASE_FINDING = {
  stream_name: "default",
  stream_type: "traces" as const,
  est_bytes_per_day: 2_000_000_000,
  total_spans: 2_000_000,
  genai_spans: 200_000,
};

const ODialogStub = {
  props: [
    "open",
    "title",
    "subTitle",
    "formId",
    "primaryButtonLabel",
    "primaryButtonDisabled",
    "primaryButtonLoading",
    "primaryButtonDataTest",
    "secondaryButtonLabel",
    "secondaryButtonDisabled",
    "secondaryButtonDataTest",
    "neutralButtonLabel",
    "neutralButtonDisabled",
  ],
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
  template: `<div v-if="open" data-test="dialog-root">
    <div data-test="dialog-body"><slot /></div>
    <button
      v-if="neutralButtonLabel"
      type="button"
      data-test="split-stream-neutral-btn"
      :disabled="neutralButtonDisabled || primaryButtonLoading"
      @click="$emit('click:neutral')"
    >{{ neutralButtonLabel }}</button>
    <button
      v-if="secondaryButtonLabel"
      type="button"
      :data-test="secondaryButtonDataTest"
      :disabled="secondaryButtonDisabled || primaryButtonLoading"
      @click="$emit('click:secondary')"
    >{{ secondaryButtonLabel }}</button>
    <button
      v-if="primaryButtonLabel"
      :type="formId ? 'submit' : 'button'"
      :form="formId"
      :data-test="primaryButtonDataTest"
      :data-loading="primaryButtonLoading ? 'true' : 'false'"
      :disabled="primaryButtonDisabled || primaryButtonLoading"
      @click="!formId && $emit('click:primary')"
    >{{ primaryButtonLabel }}</button>
  </div>`,
};

function mountDialog(findingOverrides: Partial<typeof BASE_FINDING> = {}, open = true) {
  appQueryClient.clear();
  const wrapper = mount(SplitMixedStreamDialog, {
    props: {
      open,
      finding: { ...BASE_FINDING, ...findingOverrides },
    },
    global: {
      stubs: {
        ODialog: ODialogStub,
        OProgressBar: true,
        OIcon: true,
      },
    },
  });
  return { wrapper, queryClient: appQueryClient };
}

async function submitStep1(wrapper: ReturnType<typeof mountDialog>["wrapper"]) {
  const formComp = wrapper.findComponent(OForm);
  await (
    formComp.vm as unknown as { form: { handleSubmit: () => Promise<void> } }
  ).form.handleSubmit();
  await flushPromises();
}

describe("advisorSplitPipeline helpers", () => {
  it("computes scan multiplier only when both span counts are positive", () => {
    expect(mixedSignalsMetrics({ total_spans: 2_000_000, genai_spans: 200_000 })).toMatchObject({
      genaiPct: 10,
      nonGenaiPct: 90,
      scanMultiplier: 10,
    });
    expect(mixedSignalsMetrics({ total_spans: 2_000_000, genai_spans: 0 })?.scanMultiplier).toBe(
      null,
    );
    expect(mixedSignalsMetrics({ total_spans: undefined, genai_spans: 200_000 })).toBe(null);
    expect(mixedSignalsMetrics({ total_spans: 8_000_000, genai_spans: 1_000_000 })).toMatchObject({
      genaiPct: 13,
      nonGenaiPct: 87,
    });
  });

  it("normalizes stream names identically to backend format_stream_name", () => {
    expect(normalizeStreamName("_o2-ai")).toBe("_o2_ai");
    expect(normalizeStreamName("DEFAULT")).toBe("default");
    expect(normalizeStreamName("APP-LOGS")).toBe("app_logs");
  });

  it("picks ai_traces by default and falls back to <source>_ai when taken", () => {
    expect(defaultSplitTargetStream("default", new Set(["default"]))).toBe("ai_traces");
    expect(defaultSplitTargetStream("default", new Set(["default", "ai_traces"]))).toBe(
      "default_ai",
    );
  });

  it("builds a dual-branch pipeline using is_not_null and is_null on gen_ai_operation_name", () => {
    const payload = buildSplitPipelinePayload({
      orgId: "acme",
      sourceStream: "default",
      targetStream: "ai_traces",
    });
    expect(payload.source).toEqual({
      source_type: "realtime",
      org_id: "acme",
      stream_name: "default",
      stream_type: "traces",
    });
    const conditions = payload.nodes.filter((n) => n.data.node_type === "condition");
    expect(conditions).toHaveLength(2);
    expect((conditions[0].data as any).conditions.conditions[0]).toMatchObject({
      column: "gen_ai_operation_name",
      operator: "is_not_null",
    });
    expect((conditions[1].data as any).conditions.conditions[0]).toMatchObject({
      column: "gen_ai_operation_name",
      operator: "is_null",
    });
    const outputs = payload.nodes.filter((n) => n.io_type === "output");
    expect(outputs.map((n) => (n.data as any).stream_name)).toEqual(["ai_traces", "default"]);
  });
});

describe("SplitMixedStreamDialog", () => {
  beforeEach(() => {
    getPipelines.mockResolvedValue({ data: { list: [] } });
    createPipeline.mockResolvedValue({ data: {} });
    nameList.mockImplementation(async (_org: string, type: string) => {
      if (type === "traces") return { data: { list: [{ name: "default" }] } };
      if (type === "logs") return { data: { list: [{ name: "app_logs" }] } };
      return { data: { list: [] } };
    });
  });

  afterEach(() => {
    vi.resetAllMocks();
    appQueryClient.clear();
  });

  it("makes zero network fetches while closed", async () => {
    const { wrapper, queryClient } = mountDialog({}, false);
    try {
      await flushPromises();
      expect(getPipelines).not.toHaveBeenCalled();
      expect(nameList).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
      queryClient.clear();
    }
  });

  it("pre-fills ai_traces and shows computed scan overhead from span counts", async () => {
    const { wrapper, queryClient } = mountDialog();
    try {
      await flushPromises();
      const input = wrapper.find("input");
      expect((input.element as HTMLInputElement).value).toBe("ai_traces");
      expect(wrapper.find('[data-test="split-stream-scan-overhead"]').text()).toContain("~10×");
    } finally {
      wrapper.unmount();
      queryClient.clear();
    }
  });

  it("drops scan overhead phrase when finding counts are absent", async () => {
    const { wrapper, queryClient } = mountDialog({
      total_spans: undefined,
      genai_spans: undefined,
    });
    try {
      await flushPromises();
      expect(wrapper.find('[data-test="split-stream-mix-preview"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="split-stream-scan-overhead"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
      queryClient.clear();
    }
  });

  it("blocks reserved _o2_ prefix, invalid chars, and existing non-traces streams", async () => {
    const { wrapper, queryClient } = mountDialog();
    try {
      await flushPromises();
      const input = wrapper.find("input");

      await input.setValue("_o2_ai_traces");
      await submitStep1(wrapper);
      expect(wrapper.find('[data-test="split-stream-review-step"]').exists()).toBe(false);
      expect(wrapper.text()).toContain("Stream names starting with _o2_ are reserved");

      await input.setValue("bad stream!");
      await submitStep1(wrapper);
      expect(wrapper.find('[data-test="split-stream-review-step"]').exists()).toBe(false);
      expect(wrapper.text()).toContain("Enter a valid stream name");

      await input.setValue("app_logs");
      await submitStep1(wrapper);
      expect(wrapper.find('[data-test="split-stream-review-step"]').exists()).toBe(false);
      expect(wrapper.text()).toContain("app_logs already exists as a logs stream");
    } finally {
      wrapper.unmount();
      queryClient.clear();
    }
  });

  it("normalizes targets against _o2_, source, and all non-traces stream types", async () => {
    nameList.mockImplementation(async (_org: string, type: string) => {
      if (type === "traces") return { data: { list: [{ name: "default" }] } };
      if (type === "logs") return { data: { list: [{ name: "app_logs" }] } };
      if (type === "enrichment_tables") return { data: { list: [{ name: "enrich_1" }] } };
      if (type === "profiles") return { data: { list: [{ name: "prof_1" }] } };
      return { data: { list: [] } };
    });
    const { wrapper, queryClient } = mountDialog();
    try {
      await flushPromises();
      const input = wrapper.find("input");

      await input.setValue("_o2-ai");
      await submitStep1(wrapper);
      expect(wrapper.find('[data-test="split-stream-review-step"]').exists()).toBe(false);
      expect(wrapper.text()).toContain("Stream names starting with _o2_ are reserved");

      await input.setValue("DEFAULT");
      await submitStep1(wrapper);
      expect(wrapper.find('[data-test="split-stream-review-step"]').exists()).toBe(false);
      expect(wrapper.text()).toContain("different from the source stream");

      await input.setValue("APP-LOGS");
      await submitStep1(wrapper);
      expect(wrapper.find('[data-test="split-stream-review-step"]').exists()).toBe(false);
      expect(wrapper.text()).toContain("app_logs already exists as a logs stream");

      await input.setValue("ENRICH-1");
      await submitStep1(wrapper);
      expect(wrapper.find('[data-test="split-stream-review-step"]').exists()).toBe(false);
      expect(wrapper.text()).toContain("enrich_1 already exists as a enrichment_tables stream");

      await input.setValue("PROF-1");
      await submitStep1(wrapper);
      expect(wrapper.find('[data-test="split-stream-review-step"]').exists()).toBe(false);
      expect(wrapper.text()).toContain("prof_1 already exists as a profiles stream");

      await input.setValue("My-AI");
      await submitStep1(wrapper);
      expect(wrapper.find('[data-test="split-stream-review-step"]').exists()).toBe(true);
      await wrapper.find('[data-test="split-stream-primary-btn"]').trigger("click");
      await flushPromises();
      expect(wrapper.emitted("created")).toEqual([[{ source: "default", target: "My-AI" }]]);
    } finally {
      wrapper.unmount();
      queryClient.clear();
    }
  });

  it("blocks submission while a stale cached lookup is refetching", async () => {
    const { wrapper, queryClient } = mountDialog();
    try {
      await flushPromises();
      await submitStep1(wrapper);
      expect(wrapper.find('[data-test="split-stream-review-step"]').exists()).toBe(true);

      let resolveRefetch!: (value: unknown) => void;
      getPipelines.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefetch = resolve;
          }),
      );
      void queryClient.invalidateQueries({ queryKey: pipelineKeys.list("acme") });
      await flushPromises();

      const btn = wrapper.find('[data-test="split-stream-primary-btn"]')
        .element as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
      await wrapper.find('[data-test="split-stream-primary-btn"]').trigger("click");
      await flushPromises();
      expect(createPipeline).not.toHaveBeenCalled();

      resolveRefetch({ data: { list: [] } });
      await flushPromises();
      expect(btn.disabled).toBe(false);
    } finally {
      wrapper.unmount();
      queryClient.clear();
    }
  });

  it("blocks progression while lookups are pending or failed and allows retry", async () => {
    let resolvePipelines!: (value: unknown) => void;
    getPipelines.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePipelines = resolve;
        }),
    );
    const pending = mountDialog();
    try {
      await flushPromises();
      const pendingBtn = pending.wrapper.find('[data-test="split-stream-primary-btn"]')
        .element as HTMLButtonElement;
      expect(pendingBtn.disabled).toBe(true);
      await submitStep1(pending.wrapper);
      expect(pending.wrapper.find('[data-test="split-stream-review-step"]').exists()).toBe(false);
      resolvePipelines({ data: { list: [] } });
      await flushPromises();
      expect(pendingBtn.disabled).toBe(false);
    } finally {
      pending.wrapper.unmount();
      pending.queryClient.clear();
    }

    getPipelines.mockRejectedValueOnce(new Error("network down"));
    const failed = mountDialog();
    try {
      await flushPromises();
      const failedBtn = failed.wrapper.find('[data-test="split-stream-primary-btn"]')
        .element as HTMLButtonElement;
      expect(failed.wrapper.find('[data-test="split-stream-lookups-error"]').exists()).toBe(true);
      expect(failedBtn.disabled).toBe(true);
      getPipelines.mockResolvedValueOnce({ data: { list: [] } });
      await failed.wrapper.find('[data-test="split-stream-lookups-retry"]').trigger("click");
      await flushPromises();
      expect(failed.wrapper.find('[data-test="split-stream-lookups-error"]').exists()).toBe(false);
      expect(failedBtn.disabled).toBe(false);
    } finally {
      failed.wrapper.unmount();
      failed.queryClient.clear();
    }
  });

  it("warns without blocking when target already exists as a traces stream", async () => {
    nameList.mockImplementation(async (_org: string, type: string) => {
      if (type === "traces") {
        return { data: { list: [{ name: "default" }, { name: "existing_ai" }] } };
      }
      return { data: { list: [] } };
    });
    const { wrapper, queryClient } = mountDialog();
    try {
      await flushPromises();
      await wrapper.find("input").setValue("existing_ai");
      await flushPromises();
      expect(wrapper.find('[data-test="split-stream-existing-traces-warning"]').exists()).toBe(
        true,
      );
      await submitStep1(wrapper);
      expect(wrapper.find('[data-test="split-stream-review-step"]').exists()).toBe(true);
    } finally {
      wrapper.unmount();
      queryClient.clear();
    }
  });

  it("checks for an existing realtime pipeline on open and links to Pipeline Editor", async () => {
    getPipelines.mockResolvedValue({
      data: {
        list: [
          {
            pipeline_id: "pipe-99",
            name: "existing-trace-pipe",
            enabled: true,
            source: { source_type: "realtime", stream_type: "traces", stream_name: "default" },
          },
        ],
      },
    });
    const { wrapper, queryClient } = mountDialog();
    try {
      await flushPromises();
      expect(wrapper.find('[data-test="split-stream-existing-pipeline-warning"]').exists()).toBe(
        true,
      );
      expect(
        (wrapper.find('[data-test="split-stream-primary-btn"]').element as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      await wrapper.find('[data-test="split-stream-open-existing-pipeline"]').trigger("click");
      expect(routerPush).toHaveBeenCalledWith({
        name: "pipelineEditor",
        query: { id: "pipe-99", org_identifier: "acme" },
      });
    } finally {
      wrapper.unmount();
      queryClient.clear();
    }
  });

  it("submits dual-branch pipeline, locks buttons while pending, and handles errors inline", async () => {
    let rejectCreate!: (err: unknown) => void;
    createPipeline.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectCreate = reject;
        }),
    );

    const { wrapper, queryClient } = mountDialog();
    try {
      await flushPromises();
      await submitStep1(wrapper);

      expect(wrapper.find('[data-test="split-stream-branches"]').text()).toContain("is_not_null");
      expect(wrapper.find('[data-test="split-stream-branches"]').text()).toContain("is_null");
      expect(wrapper.find("pre").exists()).toBe(false);

      await wrapper.find('[data-test="split-stream-primary-btn"]').trigger("click");
      await flushPromises();

      expect(
        wrapper.find('[data-test="split-stream-primary-btn"]').attributes("data-loading"),
      ).toBe("true");
      expect(
        (wrapper.find('[data-test="split-stream-secondary-btn"]').element as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      expect(
        (wrapper.find('[data-test="split-stream-neutral-btn"]').element as HTMLButtonElement)
          .disabled,
      ).toBe(true);

      rejectCreate({
        response: { data: { message: "Pipeline on source stream already exists" } },
      });
      await flushPromises();

      expect(wrapper.find('[data-test="split-stream-error-banner"]').text()).toContain(
        "Pipeline on source stream already exists",
      );
      expect(wrapper.find('[data-test="split-stream-error-open-editor"]').exists()).toBe(true);
      expect(wrapper.emitted("update:open")).toBeFalsy();

      createPipeline.mockRejectedValueOnce({});
      await wrapper.find('[data-test="split-stream-primary-btn"]').trigger("click");
      await flushPromises();
      expect(wrapper.find('[data-test="split-stream-error-banner"]').text()).toContain(
        "Unknown error",
      );

      createPipeline.mockResolvedValueOnce({ data: {} });
      await wrapper.find('[data-test="split-stream-primary-btn"]').trigger("click");
      await flushPromises();

      expect(createPipeline).toHaveBeenLastCalledWith({
        org_identifier: "acme",
        data: expect.objectContaining({
          source: expect.objectContaining({
            source_type: "realtime",
            stream_type: "traces",
            stream_name: "default",
          }),
        }),
      });
      expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
      expect(wrapper.emitted("created")).toEqual([[{ source: "default", target: "ai_traces" }]]);
      expect(wrapper.emitted("update:open")).toEqual([[false]]);
    } finally {
      wrapper.unmount();
      queryClient.clear();
    }
  });
});
