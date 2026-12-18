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
    const { verdicts, request } = useLibraryDryRun(
      computed(() => "org-timeout"),
      () => undefined,
    );
    request("late", async () => ({}) as never);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(verdicts.value.late).toBeUndefined();
    answer({
      data: { checks: [], summary: { checks: 0, errors: 0, fired: 0 }, end: 0, truncated: true },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(verdicts.value.late).toEqual({ state: "notRun", timedOut: true });

    // The server ran out of time, which says nothing about the alert, so reopening asks again.
    useLibraryDryRun(
      computed(() => "org-timeout"),
      () => undefined,
    ).request("late", async () => ({}) as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(alertsService.evaluate).toHaveBeenCalledTimes(2);
  });

  it("gives up the turn of a row no longer wanted, and asks again when it is back", async () => {
    vi.mocked(alertsService.evaluate)
      .mockReset()
      .mockReturnValue(new Promise(() => {}) as never);
    const { request, keepQueued } = useLibraryDryRun(
      computed(() => "org-queue"),
      () => undefined,
    );
    const asked: string[] = [];
    const ask = (key: string) =>
      request(key, async () => {
        asked.push(key);
        return {} as never;
      });
    ["a", "b", "c", "d", "e"].forEach(ask);
    keepQueued(new Set(["e"]));
    // The three running ones end at the timeout, which frees their places.
    await vi.advanceTimersByTimeAsync(76_000);
    expect(asked).toEqual(["a", "b", "c", "e"]);
    ask("d");
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual(["a", "b", "c", "e", "d"]);
  });

  it("leaves the row blank-failed once well past the deadline", async () => {
    vi.mocked(alertsService.evaluate).mockReturnValue(new Promise(() => {}) as never);
    const { verdicts, request } = useLibraryDryRun(
      computed(() => "org-hang"),
      () => undefined,
    );
    request("hung", async () => ({}) as never);
    await vi.advanceTimersByTimeAsync(80_000);
    expect(verdicts.value.hung?.state).toBe("failed");
  });
});
