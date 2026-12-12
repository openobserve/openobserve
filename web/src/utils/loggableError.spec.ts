// Copyright 2026 OpenObserve Inc.

import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios";
import { describe, expect, it } from "vitest";
import { loggableError } from "@/utils/loggableError";

const SECRET = "hunter2-plaintext";

const failedSave = (status?: number): AxiosError => {
  const config = {
    url: "/api/org/synthetics",
    method: "post",
    headers: new AxiosHeaders({
      Authorization: `Bearer ${SECRET}`,
      traceparent: "00-abc-def-01",
    }),
    data: JSON.stringify({ request: { auth: { password: SECRET } } }),
  } as InternalAxiosRequestConfig;
  const response =
    status === undefined
      ? undefined
      : { status, statusText: "", headers: {}, config, data: { code: "E_SAVE", message: SECRET } };
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, null, response);
};

describe("loggableError", () => {
  it("keeps status, code and traceparent without the request body or headers", () => {
    const out = loggableError(failedSave(400));
    expect(out).toEqual({ status: 400, code: "E_SAVE", traceparent: "00-abc-def-01" });
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it("keeps only the message for a network error", () => {
    const out = loggableError(failedSave());
    expect(out).toEqual({ traceparent: "00-abc-def-01", message: "Request failed" });
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it("tolerates non-errors", () => {
    expect(loggableError(null)).toEqual({});
    expect(loggableError("boom")).toEqual({});
  });
});
