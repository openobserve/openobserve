// Copyright 2026 OpenObserve Inc.

/** What is safe to log from a failed write: an axios error's config holds the request body. */
export const loggableError = (error: unknown): Record<string, string | number> => {
  const e = error as {
    response?: { status?: number; data?: { code?: unknown } };
    config?: { headers?: Record<string, unknown> };
  } | null;
  const out: Record<string, string | number> = {};
  if (typeof e?.response?.status === "number") out.status = e.response.status;
  if (typeof e?.response?.data?.code === "string") out.code = e.response.data.code;
  const trace = e?.config?.headers?.traceparent;
  if (typeof trace === "string") out.traceparent = trace;
  if (!e?.response && error instanceof Error) out.message = error.message;
  return out;
};
