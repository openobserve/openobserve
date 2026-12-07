// Copyright 2026 OpenObserve Inc.

const { expect } = require('@playwright/test');
const { uniqueSuffix } = require('../../playwright-tests/utils/unique-suffix.js');

/**
 * API seeding for pipeline specs that need server state the UI then has to reflect
 * (scheduled runs, runtime errors). Goes through APICleanup's fetch so cloud auth works.
 */
class PipelineSeedApi {
  constructor(apiCleanup, { org } = {}) {
    this.api = apiCleanup;
    this.org = org ?? apiCleanup.org;
  }

  async _call(method, path, body) {
    const response = await this.api._fetch(`${this.api.baseUrl}/api/${this.org}/${path}`, {
      method,
      headers: { Authorization: this.api.authHeader, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} — ${text}`);
    return text ? JSON.parse(text) : {};
  }

  async ingest(stream, rows) {
    return this._call('POST', `${stream}/_json`, rows);
  }

  /** Ingests `rows` into `stream` and waits until its schema is queryable. */
  async seedStream(stream, rows) {
    await this.ingest(stream, rows);
    await this.api.waitForStreamSchema(stream);
  }

  /** A realtime pipeline on its own `<name>_src` stream whose middle node calls `functionName`. */
  async seedFunctionPipeline(prefix, functionName, org) {
    const name = `${prefix}_${uniqueSuffix()}`;
    const id = await this.api.createPipelineUsingFunction(name, functionName, `${name}_src`, org);
    expect(id, `pipeline ${name} must be created`).toBeTruthy();
    return { id, name };
  }

  /**
   * Scheduled pipeline copying `source` into `destination` every minute.
   * @returns {Promise<string>} pipeline id
   */
  async createScheduledPipeline(name, source, destination) {
    const queryId = `q-${Date.now()}`;
    const outputId = `o-${Date.now()}`;
    const payload = {
      name,
      description: '',
      source: { source_type: 'scheduled' },
      org: this.org,
      nodes: [
        {
          id: queryId, type: 'input', io_type: 'input', position: { x: 100, y: 100 },
          data: {
            node_type: 'query', stream_type: 'logs', org_id: this.org,
            query_condition: { type: 'sql', sql: `SELECT * FROM "${source}"`, search_event_type: 'DerivedStream' },
            trigger_condition: {
              period: 1, operator: '=', threshold: 0, frequency: 1, cron: '', frequency_type: 'minutes', silence: 0,
            },
          },
        },
        {
          id: outputId, type: 'output', io_type: 'output', position: { x: 300, y: 300 },
          data: { node_type: 'stream', stream_type: 'logs', stream_name: destination, org_id: this.org },
        },
      ],
      edges: [{ id: `e-${queryId}-${outputId}`, source: queryId, target: outputId }],
    };
    return (await this._call('POST', 'pipelines', payload)).id;
  }

  /** Posts a realtime source -> condition -> destination pipeline with the condition's io_type as given, and returns the raw reply. */
  async postConditionPipeline(name, source, destination, conditionIoType) {
    const node = (id, ioType, data, y) => ({ id, type: ioType, io_type: ioType, position: { x: 200, y }, data });
    const stamp = Date.now();
    const payload = {
      name,
      description: '',
      source: { source_type: 'realtime' },
      org: this.org,
      nodes: [
        node(`in-${stamp}`, 'input', { node_type: 'stream', stream_type: 'logs', stream_name: source, org_id: this.org }, 50),
        node(`cond-${stamp}`, conditionIoType, {
          node_type: 'condition', conditions: { column: 'level', operator: '=', value: 'lpf2p_match' },
        }, 250),
        node(`out-${stamp}`, 'output', { node_type: 'stream', stream_type: 'logs', stream_name: destination, org_id: this.org }, 450),
      ],
      edges: [
        { id: `e1-${stamp}`, source: `in-${stamp}`, target: `cond-${stamp}` },
        { id: `e2-${stamp}`, source: `cond-${stamp}`, target: `out-${stamp}` },
      ],
    };
    const response = await this.api._fetch(`${this.api.baseUrl}/api/${this.org}/pipelines`, {
      method: 'POST',
      headers: { Authorization: this.api.authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : {} };
  }

  /**
   * Deletes what a test made, pipelines first since a function a pipeline calls cannot be deleted.
   * Throws once every delete has been tried if any returned other than 2xx or 404.
   */
  async cleanup({ pipelines = [], functions = [], streams = [] }) {
    const errors = [];
    const del = async (path) => {
      try {
        const response = await this.api._fetch(`${this.api.baseUrl}/api/${this.org}/${path}`, {
          method: 'DELETE',
          headers: { Authorization: this.api.authHeader },
        });
        if (!response.ok && response.status !== 404) {
          errors.push(`DELETE ${path}: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
        }
      } catch (e) {
        errors.push(`DELETE ${path}: ${e.message}`);
      }
    };
    for (const id of pipelines) await del(`pipelines/${id}`);
    for (const fn of functions) await del(`functions/${encodeURIComponent(fn)}`);
    for (const stream of streams) {
      const { name, type } = typeof stream === 'string' ? { name: stream, type: 'logs' } : stream;
      await del(`streams/${encodeURIComponent(name)}?type=${type}&delete_all=true`);
    }
    if (errors.length) throw new Error(`cleanup failed: ${errors.join('; ')}`);
  }

  /** Rows of a `_search` over the last `minutes`; a stream nothing has written yet reads as no rows, any other error throws. */
  async search(sql, type = 'logs', minutes = 30) {
    const end = Date.now() * 1000;
    const body = { query: { sql, start_time: end - minutes * 60e6, end_time: end, from: 0, size: 200 } };
    try {
      return (await this._call('POST', `_search?type=${type}`, body)).hits ?? [];
    } catch (e) {
      if (/HTTP 400 .*Search stream not found/.test(e.message)) return [];
      throw e;
    }
  }

  async pipelineIdByName(name) {
    const found = (await this.api.listPipelinesStrict()).find((p) => p.name === name);
    if (!found) throw new Error(`pipeline ${name} is not listed`);
    return found.pipeline_id;
  }

  async getPipeline(pipelineId) {
    const found = (await this.api.listPipelinesStrict()).find((p) => p.pipeline_id === pipelineId);
    if (!found) throw new Error(`pipeline ${pipelineId} is not listed`);
    return found;
  }

  /**
   * Calls `retrigger` each poll until the history records a successful run (`firing` for derived
   * streams, or `succeeded`); returns that run.
   */
  async waitForSucceededRun(pipelineId, retrigger, timeout) {
    let run;
    await expect.poll(async () => {
      await retrigger();
      const now = Date.now() * 1000;
      const query = `pipeline_id=${pipelineId}&start_time=${now - 3600e6}&end_time=${now + 60e6}&size=20`;
      const hits = (await this._call('GET', `pipelines/history?${query}`)).hits ?? [];
      run = hits.find((h) => ['firing', 'succeeded'].includes((h.status || '').toLowerCase()));
      return !!run;
    }, { timeout, intervals: [10000] }).toBe(true);
    return run;
  }

  /** Waits until the pipeline carries a last_error; returns it. */
  async waitForLastError(pipelineId, retrigger, timeout = 90000) {
    let lastError;
    await expect.poll(async () => {
      await retrigger();
      lastError = (await this.getPipeline(pipelineId)).last_error;
      return !!lastError;
    }, { timeout, intervals: [5000] }).toBe(true);
    return lastError;
  }
}

module.exports = PipelineSeedApi;
