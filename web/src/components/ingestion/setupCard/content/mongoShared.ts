// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

// MongoDB-only pieces of the MongoDB card: the collector config, the
// topology, monitoring-user and readiness scripts, and the slow-operation log parser.

/** Logs stream the slow-operation lines land in; not `_o2_dbm_server`, whose canonicalizer has no MongoDB recipe. */
export const MONGO_SLOW_OPS_STREAM = "mongodb_slow_operations";
export const MONGO_SLOWMS = 100;
export const MONGO_LOG_PATH = "/var/log/mongodb/mongod.log";
export const MONGO_DOCKER_LOG_PATH = "/var/log/mongodb-docker/mongod.log";
export const MONGO_WIN_LOG_PATH = "C:\\Program Files\\MongoDB\\Server\\7.0\\log\\mongod.log";

export type MongoTopology = "standalone" | "replica-set" | "sharded";

/** One user, one built-in role: clusterMonitor covers serverStatus, dbStats, replSetGetStatus and the profiling status. */
export const MONGO_PREPARE_JS = `db.getSiblingDB("admin").createUser({ user: "{user}", pwd: "change-me", roles: [{ role: "clusterMonitor", db: "admin" }] })`;

// Level 0 keeps the profiler off: mongod still writes every operation slower than slowms to its log, which is all the parser needs.
export const MONGO_SLOWMS_JS = `db.setProfilingLevel(0, { slowms: ${MONGO_SLOWMS} })`;

export const MONGO_SLOWMS_CONF = `# mongod.conf — survives a restart; the runtime command above does not.
operationProfiling:
  mode: off
  slowOpThresholdMs: ${MONGO_SLOWMS}
systemLog:
  destination: file
  path: ${MONGO_LOG_PATH}
  logAppend: true`;

/** Prints the value for the Members field, or a FAIL row when the server is not that topology. */
export function mongoTopologyJs(topology: MongoTopology): string {
  switch (topology) {
    case "standalone":
      return `const h = db.hello();
print(h.setName || h.msg === "isdbgrid" ? "FAIL  this server is not a standalone: pick Replica set or Sharded" : "OK    standalone: enter the host:port the collector reaches it on as Members");`;
    case "replica-set":
      return `const h = db.hello();
print(h.setName ? h.hosts.join(",") : "FAIL  this server is not a replica set member");`;
    case "sharded":
      return `const h = db.hello();
print(h.msg === "isdbgrid" ? db.getSiblingDB("config").mongos.find({}, { _id: 1 }).toArray().map((m) => m._id).join(",") : "FAIL  connect to a mongos, not a shard member");`;
  }
}

export interface MongoCheckOptions {
  /** Adds the log-destination row the slow-operation tail depends on. */
  logRows: boolean;
  /** Adds the slowms row; Atlas manages the threshold itself. */
  slowmsRow: boolean;
  /** The Members input whose every entry is pinged. */
  membersId?: string;
}

/** Readiness rows, each printing OK or FAIL with its fix. */
export function mongoCheckJs(o: MongoCheckOptions): string {
  const rows = [
    `const u = db.getSiblingDB("admin").getUser("{user}");`,
    `print(u && u.roles.some((r) => r.role === "clusterMonitor") ? "OK    {user} has clusterMonitor" : "FAIL  create {user} with clusterMonitor (user step)");`,
  ];
  if (o.slowmsRow) {
    rows.push(
      `const p = db.getSiblingDB("admin").getProfilingStatus();`,
      `print(p.slowms <= ${MONGO_SLOWMS * 10} ? \`OK    slowms is \${p.slowms} ms\` : \`FAIL  slowms is \${p.slowms} ms: run the threshold step\`);`,
    );
  }
  if (o.membersId) {
    // Pinged from where this shell runs; the collector must resolve the same names.
    rows.push(
      `for (const m of "{${o.membersId}}".split(",").map((s) => s.trim()).filter(Boolean)) {`,
      `  try {`,
      `    const r = new Mongo(\`mongodb://\${m}/?directConnection=true&serverSelectionTimeoutMS=3000\`).getDB("admin").runCommand({ hello: 1 });`,
      `    print(\`OK    \${m} answers as \${r.msg === "isdbgrid" ? "mongos" : r.setName ? (r.isWritablePrimary ? "primary" : "secondary") + " of " + r.setName : "standalone"}\`);`,
      `  } catch (e) {`,
      `    print(\`FAIL  \${m} is unreachable: \${e.message}\`);`,
      `  }`,
      `}`,
    );
  }
  if (o.logRows) {
    rows.push(
      `const log = db.adminCommand({ getCmdLineOpts: 1 }).parsed.systemLog || {};`,
      `print(log.destination === "file" ? \`OK    log file \${log.path}\` : "FAIL  mongod logs to stdout: set systemLog.destination to file (threshold step)");`,
    );
  }
  return rows.join("\n");
}

/** One mongosh invocation with the script in single quotes; the scripts use only double quotes and backticks. */
export const mongoshEval = (connect: string, js: string) => `${connect} --quiet --eval '
${js}
'`;

// json_parser lifts the structured line; everything but the slow-operation fields is dropped before export.
const SLOW_OPS_OPERATORS = `      - type: json_parser
        timestamp:
          parse_from: attributes.t["$$date"]
          layout_type: gotime
          layout: "2006-01-02T15:04:05.000Z07:00"
      - type: filter
        expr: 'attributes.msg != "Slow query"'
      - type: regex_parser
        regex: '"command":\\{"(?P<command_name>[A-Za-z]+)"'
        on_error: send
      - type: move
        from: attributes.attr.ns
        to: attributes.namespace
      - type: move
        from: attributes.attr.durationMillis
        to: attributes.duration_ms
      - type: move
        if: 'attributes.attr?.planSummary != nil'
        from: attributes.attr.planSummary
        to: attributes.plan_summary
      - type: move
        if: 'attributes.attr?.docsExamined != nil'
        from: attributes.attr.docsExamined
        to: attributes.docs_examined
      - type: move
        if: 'attributes.attr?.keysExamined != nil'
        from: attributes.attr.keysExamined
        to: attributes.keys_examined
      - type: move
        if: 'attributes.attr?.nreturned != nil'
        from: attributes.attr.nreturned
        to: attributes.docs_returned
      - type: move
        if: 'attributes.attr?.queryHash != nil'
        from: attributes.attr.queryHash
        to: attributes.query_hash
      - type: move
        if: 'attributes.attr?.appName != nil'
        from: attributes.attr.appName
        to: attributes.app_name
      - type: retain
        fields:
          - attributes.namespace
          - attributes.duration_ms
          - attributes.plan_summary
          - attributes.docs_examined
          - attributes.keys_examined
          - attributes.docs_returned
          - attributes.query_hash
          - attributes.app_name
          - attributes.command_name`;

export interface MongoConfigOptions {
  /** The card input naming the instance (and, on Atlas, the SRV host). */
  hostId: string;
  /** The Members input: a comma-separated seed list the receiver joins into one connection string. */
  membersId?: string;
  /** Atlas: the project input; switches to `mongodb+srv` with verified TLS and adds the Atlas API receiver. */
  atlasProjectId?: string;
  /** Present only where the collector can read mongod's log file. */
  logPathId?: string;
}

/** The whole collector config: metrics, and (where a log file is readable) slow operations into their own logs stream. */
export function mongoCollectorConfig(o: MongoConfigOptions): string {
  const atlas = o.atlasProjectId !== undefined;
  const connection = atlas
    ? `      - endpoint: {${o.hostId}}
    scheme: mongodb+srv
    tls:
      insecure: false`
    : `      # Any reachable member finds the rest; list them all so one being down does not stop the scrape.
      - endpoint: {${o.membersId}}
    tls:
      insecure: true`;
  const atlasReceiver = atlas
    ? `
  # Host metrics only the Atlas API has (CPU, disk, IOPS), read with a project API key.
  mongodbatlas:
    public_key: \${env:MONGODB_ATLAS_PUBLIC_KEY}
    private_key: \${env:MONGODB_ATLAS_PRIVATE_KEY}
    collection_interval: 3m
    projects:
      - name: "{${o.atlasProjectId}}"`
    : "";
  const filelog = o.logPathId
    ? `
  filelog/mongodb_slow_operations:
    include: [{${o.logPathId}}]
    start_at: end
    operators:
${SLOW_OPS_OPERATORS}`
    : "";
  const slowPipeline = o.logPathId
    ? `
    logs/slow_operations:
      receivers: [filelog/mongodb_slow_operations]
      processors: [memory_limiter, resource/identity]
      exporters: [otlphttp/openobserve_slow]`
    : "";
  const slowExporter = o.logPathId
    ? `
  otlphttp/openobserve_slow:
    logs_endpoint: {url}/api/{org}/v1/logs
    headers:
      Authorization: Basic {token}
      stream-name: ${MONGO_SLOW_OPS_STREAM}
    sending_queue:
      sizer: items
      queue_size: 1000000
      batch:
        flush_timeout: 10s`
    : "";
  return `receivers:
  mongodb:
    hosts:
${connection}
    username: \${env:MONGODB_USER}
    password: \${env:MONGODB_PASSWORD}
    collection_interval: 60s
    initial_delay: 1s${atlasReceiver}${filelog}

processors:
  memory_limiter:
    check_interval: 1s
    limit_mib: 256
  # Names the instance after the host you typed; the receiver's own id is a random-looking UUID.
  resource/identity:
    attributes:
      - key: server.address
        value: "{${o.hostId}}"
        action: upsert
      - key: service.instance.id
        value: "{${o.hostId}}"
        action: upsert

exporters:
  otlphttp/openobserve:
    endpoint: {url}/api/{org}
    headers:
      Authorization: Basic {token}
      stream-name: default
    sending_queue:
      batch:
        flush_timeout: 10s${slowExporter}

service:
  pipelines:
    metrics:
      receivers: [${atlas ? "mongodb, mongodbatlas" : "mongodb"}]
      processors: [memory_limiter, resource/identity]
      exporters: [otlphttp/openobserve]${slowPipeline}`;
}
