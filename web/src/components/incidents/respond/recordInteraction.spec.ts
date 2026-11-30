import { effectScope } from "vue";
import { expect, it, vi } from "vitest";
import type { IncidentCurrentAttempt, IncidentRecordRequest } from "@/services/incidents";
import { usePageTeamConfirm } from "./usePageTeamConfirm";
import { useRecordMitigation } from "./useRecordMitigation";

function attempt(id: string): IncidentCurrentAttempt {
  return {
    attempt_id: id,
    applied_by: "priya@example.com",
    at: 1,
    summary: "Rollback",
    check_at: 2,
  };
}

it("R17 uses both attempt guards on confirm and replaces the prompt on a second 409", async () => {
  const first = attempt("first");
  const newer = attempt("newer");
  const write = vi
    .fn()
    .mockRejectedValueOnce({ isAxiosError: true, response: { status: 409, data: first } })
    .mockRejectedValueOnce({ isAxiosError: true, response: { status: 409, data: newer } });
  const changed = vi.fn();
  const flow = useRecordMitigation(write, changed, vi.fn(), () => "Could not record");
  const request: IncidentRecordRequest = {
    kind: "failover",
    summary: "Fail over orders-db",
    expected_attempt_id: "initial",
  };
  await flow.submit(request);
  expect(flow.attempt.value).toEqual(first);
  await flow.supersede();
  expect(write.mock.calls).toEqual([
    [request],
    [{ ...request, expected_attempt_id: "first", supersede_attempt_id: "first" }],
  ]);
  expect(flow.attempt.value).toEqual(newer);
  expect(changed).not.toHaveBeenCalled();
  flow.clear();
  expect(flow.attempt.value).toBeUndefined();
  expect(write).toHaveBeenCalledTimes(2);
});

it("Page requires two taps within five seconds and Escape disarms it", () => {
  vi.useFakeTimers();
  const scope = effectScope();
  const confirm = scope.run(usePageTeamConfirm)!;
  try {
    expect(confirm.press()).toBe(false);
    expect(confirm.confirming.value).toBe(true);
    vi.advanceTimersByTime(4_999);
    expect(confirm.press()).toBe(true);
    expect(confirm.confirming.value).toBe(false);

    expect(confirm.press()).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(confirm.confirming.value).toBe(false);
    expect(confirm.press()).toBe(false);
    confirm.cancel();
    expect(confirm.confirming.value).toBe(false);
    expect(confirm.press()).toBe(false);
  } finally {
    scope.stop();
    vi.useRealTimers();
  }
});
