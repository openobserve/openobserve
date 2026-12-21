const testLogger = require('./test-logger.js');

// Short enough that a few calls inside one hook stay well under the 300 s CI timeout, long enough to ride out a brief breaker trip.
const BACKOFF_MS = [5000, 10000, 15000, 20000];
const INGEST_RETRY_BUDGET_MS = BACKOFF_MS.reduce((total, ms) => total + ms, 0);
// Alpha's ingest proxy has answered 503 "upstream connect error" for several minutes at a time.
const INGEST_OUTAGE_BUDGET_MS = 3 * 60 * 1000;
// Only answers that prove nothing was stored: a 502/504 or a dropped connection may follow a write, and a resend would double the rows.
const RETRY_STATUSES = new Set([429, 503]);
const NOT_SENT_ERROR = /ECONNREFUSED|EAI_AGAIN/;
// A proxy closing an idle keep-alive socket fails the next call this way; opt-in, as a write may have landed before the drop.
const DROPPED_ERROR = /socket hang up|ECONNRESET|ETIMEDOUT/;

/** Re-sends an ingest request on 429/503, a refused connection or, with `resendDropped`, a dropped socket, and returns the last response unread; a finite `deadline` (epoch ms) shares one budget across calls and keeps retrying at the last backoff until it passes. */
async function ingestWithRetry(send, { label = 'ingest', deadline = Infinity, resendDropped = false } = {}) {
  for (let attempt = 1; ; attempt++) {
    const waitMs = BACKOFF_MS[attempt - 1] ?? (Number.isFinite(deadline) ? BACKOFF_MS.at(-1) : undefined);
    const canRetry = () => waitMs !== undefined && Date.now() + waitMs <= deadline;
    let response;
    try {
      response = await send();
    } catch (error) {
      const message = String(error && error.message ? error.message : error);
      // Node's fetch reports only "fetch failed" and keeps the socket error code on `cause`.
      const cause = String(error?.cause?.code ?? error?.cause?.message ?? '');
      const text = `${message} ${cause}`;
      const retryable = NOT_SENT_ERROR.test(text) || (resendDropped && DROPPED_ERROR.test(text));
      if (!canRetry() || !retryable) throw error;
      testLogger.warn('Ingest request failed, retrying', { label, attempt, waitMs, error: message.slice(0, 200) });
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }

    const status = typeof response.status === 'function' ? response.status() : response.status;
    if (!RETRY_STATUSES.has(status) || !canRetry()) return response;
    const body = await response.text().catch(() => '');
    testLogger.warn('Ingest refused, retrying', { label, attempt, status, waitMs, body: body.slice(0, 200) });
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

module.exports = { ingestWithRetry, INGEST_RETRY_BUDGET_MS, INGEST_OUTAGE_BUDGET_MS };
