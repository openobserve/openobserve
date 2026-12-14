import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computed } from "vue";
import alertsService from "@/services/alerts";
import { useLibraryDryRun } from "./libraryPaneData";

vi.mock("@/services/alerts", () => ({ default: { evaluate: vi.fn() } }));

describe("useLibraryDryRun", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("keeps waiting past the server's 60 s deadline for its answer", async () => {
    let answer: (value: unknown) => void = () => {};
    vi.mocked(alertsService.evaluate).mockReturnValue(
      new Promise((resolve) => (answer = resolve)) as never,
    );
    const { verdicts, request } = useLibraryDryRun(computed(() => "org-timeout"));
    request("late", async () => ({}) as never);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(verdicts.value.late).toBeUndefined();
    answer({
      data: { checks: [], summary: { checks: 0, errors: 0, fired: 0 }, end: 0, truncated: true },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(verdicts.value.late?.state).toBe("noData");
  });

  it("leaves the row blank-failed once well past the deadline", async () => {
    vi.mocked(alertsService.evaluate).mockReturnValue(new Promise(() => {}) as never);
    const { verdicts, request } = useLibraryDryRun(computed(() => "org-hang"));
    request("hung", async () => ({}) as never);
    await vi.advanceTimersByTimeAsync(80_000);
    expect(verdicts.value.hung?.state).toBe("failed");
  });
});
