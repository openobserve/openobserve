import { describe, expect, it } from "vitest";
import { createApp, defineComponent, h } from "vue";
import { provideAlertTestRun } from "./useAlertTestRun";

describe("provideAlertTestRun", () => {
  it("stops a running dry run when the form that owns it unmounts", () => {
    let run!: ReturnType<typeof provideAlertTestRun>;
    const Host = defineComponent({
      setup() {
        run = provideAlertTestRun();
        return () => h("div");
      },
    });
    const app = createApp(Host);
    app.mount(document.createElement("div"));
    run.state.value = "running";
    expect(run.state.value).toBe("running");
    app.unmount();
    expect(run.state.value).toBe("idle");
  });
});
