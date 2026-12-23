
import logsdata from "../../../test-data/logs_data.json";
import { ingestBase } from '../../playwright-tests/utils/ingest-url.js';
const http = require('http');
const https = require('https');
const nodeFetch = require('node-fetch');
const testLogger = require('../../playwright-tests/utils/test-logger.js');
const { getAuthHeaders, getOrgIdentifier } = require('../../playwright-tests/utils/cloud-auth.js');

// node-fetch v2 keep-alive pooling + gzip decompression is the root cause of
// "Premature close" / ECONNRESET flakiness in CI.
// Pick the agent by protocol so both local (http://localhost) and cloud/alpha
// (https://) ingestion URLs work — an http.Agent rejects https:// URLs.
const noKeepAliveHttpAgent = new http.Agent({ keepAlive: false });
const noKeepAliveHttpsAgent = new https.Agent({ keepAlive: false });
const selectAgent = (parsedURL) =>
  parsedURL.protocol === 'https:' ? noKeepAliveHttpsAgent : noKeepAliveHttpAgent;

async function fetchWithRetry(url, options, maxRetries = 3) {
  const requestOpts = { ...options, compress: false, agent: selectAgent };
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await nodeFetch(url, requestOpts);
      // Retry transient 5xx (alpha returns 503/502 on ingestion during load spikes) —
      // a bare fetch treats those as success and the caller throws on the first one.
      // A persistent 5xx still returns after maxRetries, so nothing is masked.
      if (response.status >= 500 && attempt < maxRetries) {
        const backoffMs = 800 * (attempt + 1);
        testLogger.warn('Transient 5xx from ingestion, retrying', { url, status: response.status, attempt: attempt + 1, maxRetries, backoffMs });
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        continue;
      }
      return response;
    } catch (err) {
      const message = String(err && err.message ? err.message : err);
      const isTransient = /premature close|ECONNRESET|socket hang up|network|EPIPE|other side closed/i.test(message);
      if (!isTransient) {
        testLogger.warn('Non-transient fetch error (not retrying)', { url, error: message });
        throw err;
      }
      if (attempt === maxRetries) throw err;
      const backoffMs = 500 * (attempt + 1);
      testLogger.warn('Transient fetch error, retrying ingestion', { url, attempt: attempt + 1, maxRetries, error: message, backoffMs });
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }
}

export class IngestionPage {
  constructor(page) {
    this.page = page;
  }
  async ingestion() {
    const orgId = getOrgIdentifier();
    const streamName = "e2e_automate";
    const headers = getAuthHeaders();
    const fetchResponse = await fetchWithRetry(
      `${ingestBase(process.env.INGESTION_URL)}/api/${orgId}/${streamName}/_json`,
      {
        method: "POST",
        headers: headers,
        body: JSON.stringify(logsdata),
      }
    );
    try {
      const response = await fetchResponse;
      const contentType = response.headers.get("content-type");
      if (contentType && contentType.includes("application/json")) {
        const jsonData = await response.json();
        testLogger.debug(`ingestion: Status ${response.status}`);
        testLogger.debug(`ingestion: URL ${response.url}`);
      } else {
        const textData = await response.text();
        testLogger.warn("ingestion: Response is not JSON:", textData);
      }
    } catch (error) {
      testLogger.error("ingestion: Failed to parse JSON response:", error);
    }
  }

  async ingestionJoin() {
    const orgId = getOrgIdentifier();
    const headers = getAuthHeaders();

    // Ingest to both default and e2e_automate streams for join queries
    const streams = ["default", "e2e_automate"];

    for (const streamName of streams) {
      const fetchResponse = await fetch(
        `${ingestBase(process.env.INGESTION_URL)}/api/${orgId}/${streamName}/_json`,
        {
          method: "POST",
          headers: headers,
          body: JSON.stringify(logsdata),
        }
      );
      try {
        const response = await fetchResponse;
        const contentType = response.headers.get("content-type");
        if (contentType && contentType.includes("application/json")) {
          const jsonData = await response.json();
          testLogger.debug(`ingestionJoin: Status ${response.status}`);
          testLogger.debug(`ingestionJoin: URL ${response.url}`);
        } else {
          const textData = await response.text();
          testLogger.warn("ingestionJoin: Response is not JSON:", textData);
        }
      } catch (error) {
        testLogger.error("ingestionJoin: Failed to parse JSON response:", error);
      }
    }
  }

  async ingestionMultiOrg(orgId) {
    const streamName = "e2e_automate";
    const headers = getAuthHeaders();
    const fetchResponse = await fetchWithRetry(
      `${ingestBase(process.env.INGESTION_URL)}/api/${orgId}/${streamName}/_json`,
      {
        method: "POST",
        headers: headers,
        body: JSON.stringify(logsdata),
      }
    );
    try {
      const response = await fetchResponse;
      const contentType = response.headers.get("content-type");
      if (contentType && contentType.includes("application/json")) {
        const jsonData = await response.json();
        testLogger.debug(`ingestionMultiOrg: Status ${response.status}`);
        testLogger.debug(`ingestionMultiOrg: URL ${response.url}`);
      } else {
        const textData = await response.text();
        testLogger.warn("ingestionMultiOrg: Response is not JSON:", textData);
      }
    } catch (error) {
      testLogger.error("ingestionMultiOrg: Failed to parse JSON response:", error);
    }
  }

  async ingestionMultiOrgStream(orgId, streamName) {
    const headers = getAuthHeaders();
    const fetchResponse = await fetchWithRetry(
      `${ingestBase(process.env.INGESTION_URL)}/api/${orgId}/${streamName}/_json`,
      {
        method: "POST",
        headers: headers,
        body: JSON.stringify(logsdata),
      }
    );
    try {
      const response = await fetchResponse;
      const contentType = response.headers.get("content-type");
      if (contentType && contentType.includes("application/json")) {
        const jsonData = await response.json();
        testLogger.debug(`ingestionMultiOrgStream: Status ${response.status}`);
        testLogger.debug(`ingestionMultiOrgStream: URL ${response.url}`);
      } else {
        const textData = await response.text();
        testLogger.warn("ingestionMultiOrgStream: Response is not JSON:", textData);
      }
    } catch (error) {
      testLogger.error("ingestionMultiOrgStream: Failed to parse JSON response:", error);
    }
  }

  /**
   * Ingest data to unique streams for UNION query testing
   * Uses unique stream names with testRunId to avoid "stream being deleted" conflicts
   * @param {string} testRunId - Unique identifier for this test run (e.g., Date.now().toString(36))
   * @returns {Promise<{streamA: string, streamB: string, results: object}>} Stream names and ingestion results
   */
  async ingestionJoinUnion(testRunId = null) {
    const orgId = getOrgIdentifier();
    const ingestionUrl = process.env["INGESTION_URL"];

    // Validate environment variables
    if (!orgId || !ingestionUrl) {
      const missing = [];
      if (!orgId) missing.push("ORGNAME");
      if (!ingestionUrl) missing.push("INGESTION_URL");
      throw new Error(`ingestionJoinUnion: Missing required environment variables: ${missing.join(", ")}`);
    }

    // Generate unique stream names using testRunId (like SDR tests do)
    const runId = testRunId || Date.now().toString(36);
    const streamA = `e2e_join_a_${runId}`;
    const streamB = `e2e_join_b_${runId}`;
    const streams = [streamA, streamB];

    const headers = getAuthHeaders();

    const results = { success: [], failed: [] };

    testLogger.info(`ingestionJoinUnion: Starting ingestion to UNIQUE streams: ${streams.join(", ")}`);
    testLogger.debug(`ingestionJoinUnion: TestRunId: ${runId}`);
    testLogger.debug(`ingestionJoinUnion: Using URL: ${ingestionUrl}/api/${orgId}/[stream]/_json`);

    // Ingest data to each stream
    for (const streamName of streams) {
      const url = `${ingestBase(ingestionUrl)}/api/${orgId}/${streamName}/_json`;
      testLogger.debug(`ingestionJoinUnion: Ingesting to stream '${streamName}' at ${url}`);

      try {
        const response = await fetchWithRetry(url, {
          method: "POST",
          headers: headers,
          body: JSON.stringify(logsdata),
        });

        const statusCode = response.status;
        const contentType = response.headers.get("content-type");

        let responseBody;
        if (contentType && contentType.includes("application/json")) {
          responseBody = await response.json();
        } else {
          responseBody = await response.text();
        }

        testLogger.debug(`ingestionJoinUnion: Stream '${streamName}' - Status: ${statusCode}`);
        testLogger.debug(`ingestionJoinUnion: Stream '${streamName}' - Response: ${JSON.stringify(responseBody)}`);

        if (statusCode >= 200 && statusCode < 300) {
          results.success.push({ stream: streamName, status: statusCode, response: responseBody });
          testLogger.debug(`ingestionJoinUnion: ✓ Stream '${streamName}' ingestion SUCCEEDED`);
        } else {
          results.failed.push({ stream: streamName, status: statusCode, response: responseBody });
          testLogger.error(`ingestionJoinUnion: ✗ Stream '${streamName}' ingestion FAILED with status ${statusCode}`);
        }
      } catch (error) {
        results.failed.push({ stream: streamName, error: error.message });
        testLogger.error(`ingestionJoinUnion: ✗ Stream '${streamName}' ingestion ERROR: ${error.message}`);
      }
    }

    // Summary
    testLogger.info(`ingestionJoinUnion: Results - Success: ${results.success.length}, Failed: ${results.failed.length}`);

    if (results.failed.length > 0) {
      const failedStreams = results.failed.map(f => `${f.stream} (${f.status || f.error})`).join(", ");
      throw new Error(`ingestionJoinUnion: Failed to ingest to streams: ${failedStreams}`);
    }

    // Return stream names so test can use them for selection
    return { streamA, streamB, testRunId: runId, results };
  }

  /** Delete the logs streams ingestionJoinUnion created; throws listing every stream whose delete did not return 200. */
  async deleteJoinUnionStreams(streams, request = this.page.request) {
    const orgId = getOrgIdentifier();
    const baseUrl = (process.env.ZO_BASE_URL || "").replace(/\/+$/, "");
    const failed = [];
    for (const streamName of streams.filter(Boolean)) {
      const response = await request.delete(`${baseUrl}/api/${orgId}/streams/${streamName}?type=logs`, {
        headers: getAuthHeaders(),
      });
      if (response.status() !== 200) failed.push(`${streamName} (${response.status()})`);
    }
    if (failed.length > 0) {
      throw new Error(`deleteJoinUnionStreams: failed to delete ${failed.join(", ")}`);
    }
  }
}
