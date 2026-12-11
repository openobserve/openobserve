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

import { describe, it, expect } from "vitest";

import { gt } from "@/types/i18n";

import type { RichCardContent, RichCardStep, RichCardStepVariant } from "../types";
import {
  MYSQL_DBM_CONFIG_YAML,
  PG_DBM_AUTO_EXPLAIN_CONF,
  PG_DBM_CONFIG_YAML,
  PG_DBM_LOG_LINE_PREFIXES,
  PG_DBM_LOG_SETTINGS,
  PG_DBM_LOGGING_CONF,
  BITNAMI_PRELOAD_VALUE,
  PG_DBM_PARAMS,
  PG_DBM_SELF_HOSTED_CONF,
  pgDbmSetupConfig,
  pgParamRdsValue,
  pgParamsAzCommands,
  pgParamsBitnamiValues,
  pgParamsCnpgYaml,
  pgParamsConf,
  pgParamsDockerFlags,
  pgParamsGcloudFlags,
  pgParamsRdsJson,
  PG_TOP_QUERY_DATABASE,
  AZURE_PG_LOGS_PORTAL_URL,
  AZURE_PG_LOGS_TEMPLATE_URL,
  PG_AZURE_LOG_PARAMS,
} from "./dbmShared";
import { collectorInstallStep, writeConfigVariants } from "./otelShared";
import postgresCard, { type PgHostingId } from "./postgres";
import redisCard from "./redis";

const SUBS = { url: "https://test.openobserve.ai", org: "test-org", token: "test-ingest-token" };
const card = postgresCard(SUBS, gt);

const TABS: PgHostingId[] = [
  "self-hosted",
  "docker",
  "kubernetes",
  "rds",
  "aurora",
  "cloud-sql",
  "alloydb",
  "azure",
];
const LOG_TABS: PgHostingId[] = ["self-hosted", "docker"];
const NETWORK_TABS = TABS.filter((t) => !LOG_TABS.includes(t));
/** Azure reads no log file, but its Diagnostic Settings pipeline delivers the same log events. */
const VERIFY_LOG_TABS: PgHostingId[] = [...LOG_TABS, "azure"];
const AZURE_LOG_STEPS = ["azure-logs-params", "azure-logs-deploy"];

const visible = (c: RichCardContent, tab: PgHostingId): RichCardStep[] =>
  c.steps.filter((s) => !s.hostings || s.hostings.includes(tab));
const ids = (tab: PgHostingId) => visible(card, tab).map((s) => s.id);
const variantIds = (s: RichCardStep) => (s.variants ?? []).map((v) => v.id);
const firstCode = (s: RichCardStep) => {
  const v = s.variants?.[0] as RichCardStepVariant | undefined;
  return v?.code?.raw ?? s.code?.raw ?? "";
};
/** The id prefix every per-tab step uses; the first tab keeps the bare ids the older specs name. */
const sid = (tab: PgHostingId, base: string) => (tab === "self-hosted" ? base : `${base}-${tab}`);
const variants = (s: RichCardStep) => (s.variants ?? []) as RichCardStepVariant[];
const allInputIds = (s: RichCardStep) => [
  ...(s.inputs ?? []).map((i) => i.id),
  ...variants(s).flatMap((v) => (v.inputs ?? []).map((i) => i.id)),
];
const variantInput = (s: RichCardStep, variantId: string, inputId: string) =>
  variants(s)
    .find((v) => v.id === variantId)!
    .inputs!.find((i) => i.id === inputId)!;
/** The check SQL as the SQL-client variant carries it, free of any shell wrapper. */
const checkSql = (tab: PgHostingId) =>
  (
    variants(visible(card, tab).find((s) => s.id === sid(tab, "check"))!).find(
      (v) => v.id === "sql-client",
    ) as RichCardStepVariant
  ).code.raw;

describe("the Postgres card has one tab per hosting", () => {
  it("lists the eight hostings in order, each with a one-line description", () => {
    expect(card.hostings!.map((h) => h.id)).toEqual(TABS);
    for (const h of card.hostings!) {
      expect(h.descriptionKey, `${h.id} needs a description`).toBeDefined();
      expect(h.icon, `${h.id} needs an icon`).toBeTruthy();
    }
  });

  it.each(TABS)("%s: shows the same journey in the same order", (tab) => {
    const auto = tab !== "kubernetes";
    const expected = [
      sid(tab, "prepare"),
      sid(tab, "params"),
      ...(LOG_TABS.includes(tab) ? ["dbm-auto-explain"] : []),
      sid(tab, "check"),
      ...(auto ? [sid(tab, "quick-install")] : []),
      sid(tab, "install"),
      sid(tab, "configure"),
      sid(tab, "run"),
      ...(LOG_TABS.includes(tab) ? [sid(tab, "run-service")] : []),
      "verify",
      // The ARM pipeline is its own route, so it follows the collector's verify step rather than the parameters.
      ...(tab === "azure" ? AZURE_LOG_STEPS : []),
      VERIFY_LOG_TABS.includes(tab) ? "verify-dbm" : "verify-dbm-network",
    ];
    expect(ids(tab)).toEqual(expected);
  });

  it.each(TABS)("%s: groups every step under a section, collector apart from the rest", (tab) => {
    const steps = visible(card, tab);
    for (const s of steps) expect(s.sectionKey, `${s.id} needs a section`).toBeDefined();
    const runs = steps
      .map((s) => s.sectionKey)
      .filter((key, i, all) => i === 0 || all[i - 1] !== key);
    expect(runs).toEqual([
      "dbmSources.pgSectionPrepare",
      "dbmSources.pgSectionCollector",
      ...(tab === "azure" ? ["dbmSources.pgSectionAzureLogs"] : []),
      "dbmSources.pgSectionVerify",
    ]);
  });

  it("gives every step a unique id", () => {
    const all = card.steps.map((s) => s.id);
    expect(new Set(all).size).toBe(all.length);
  });

  it("has no auto step on the Kubernetes tab, where the installer cannot run", () => {
    expect(visible(card, "kubernetes").some((s) => s.mode === "auto")).toBe(false);
    for (const tab of TABS.filter((t) => t !== "kubernetes"))
      expect(
        visible(card, tab)
          .filter((s) => s.mode === "auto")
          .map((s) => s.id),
      ).toEqual([sid(tab, "quick-install")]);
  });

  it("keeps the metrics verify step shared and the only detection anchor", () => {
    const anchors = card.steps.filter((s) => s.detectionAnchor);
    expect(anchors.map((s) => s.id)).toEqual(["verify"]);
    expect(anchors[0].hostings).toBeUndefined();
  });
});

describe("log-file steps never leak into hostings without a readable log", () => {
  it.each(NETWORK_TABS)("%s: ships no filelog receiver, no log path and no auto_explain", (tab) => {
    const steps = visible(card, tab);
    expect(steps.map((s) => s.id)).not.toContain("dbm-auto-explain");
    expect(steps.map((s) => s.id)).not.toContain(sid(tab, "run-service"));
    const configure = steps.find((s) => s.id === sid(tab, "configure"))!;
    expect(allInputIds(configure)).not.toEqual(expect.arrayContaining(["logpath"]));
    const yaml = firstCode(configure);
    expect(yaml).not.toContain("filelog/pg_deadlocks");
    expect(yaml).not.toContain("{logpath}");
    expect(yaml).not.toContain("{dockerLogpath}");
    const quick = steps.find((s) => s.id === sid(tab, "quick-install"));
    if (quick) {
      const dbm = quick.variants!.find((v) => v.id === "metrics-dbm") as RichCardStepVariant;
      // The installer would otherwise tail its default path, which on a shared host is another server's log.
      expect(dbm.code.raw).toContain("--dbm \\\n  --log-path=none");
      expect(dbm.code.raw.match(/--log-path/g)).toHaveLength(1);
      expect(
        (quick.variants!.find((v) => v.id === "metrics") as RichCardStepVariant).code.raw,
      ).not.toContain("--log-path");
      expect(dbm.inputs).toBeUndefined();
    }
    const pipeline = VERIFY_LOG_TABS.includes(tab);
    const verify = steps.find((s) => s.id === (pipeline ? "verify-dbm" : "verify-dbm-network"))!;
    expect(verify.links!.map((l) => l.id).includes("deadlocks")).toBe(pipeline);
    if (!pipeline) expect(verify.descriptionKey).toBe("dbmSources.dbmVerifyNetworkDesc");
  });

  it.each(LOG_TABS)("%s: tails the log with its own path input", (tab) => {
    const steps = visible(card, tab);
    const configure = steps.find((s) => s.id === sid(tab, "configure"))!;
    const linux = configure.variants![0] as RichCardStepVariant;
    const logInput = linux.inputs!.find((i) => i.id.toLowerCase().includes("logpath"))!;
    expect(logInput).toBeDefined();
    expect(linux.code.raw).toContain(`include: [{${logInput.id}}]`);
    // The auto installer's path field is the same input, so one typed path serves both modes.
    const quick = steps.find((s) => s.id === sid(tab, "quick-install"))!;
    const dbm = quick.variants!.find((v) => v.id === "metrics-dbm") as RichCardStepVariant;
    expect(dbm.inputs!.map((i) => i.id)).toEqual([logInput.id]);
    expect(dbm.code.raw).toContain(`{flag:${logInput.id}}`);
    expect(steps.find((s) => s.id === "verify-dbm")!.links!.map((l) => l.id)).toContain(
      "deadlocks",
    );
  });

  it("gives the Docker tab the data-volume log path, not the distro's", () => {
    const configure = visible(card, "docker").find((s) => s.id === "configure-docker")!;
    const logInput = variantInput(configure, "docker", "dockerLogpath");
    expect(logInput.default).toBe("/var/lib/docker/volumes/pgdata/_data/log/postgresql-*.log");
    const self = visible(card, "self-hosted").find((s) => s.id === "configure")!;
    expect(variantInput(self, "linux-amd64", "logpath").default).toBe(
      "/var/log/postgresql/postgresql*.log",
    );
  });

  // logging_collector = on moves the log under PGDATA, where no default path on the card would find it.
  it("pins the self-hosted log directory to the card's default path and checks it", () => {
    const conf = visible(card, "self-hosted").find((s) => s.id === "params")!.code!.raw;
    expect(conf).toContain("log_directory = '/var/log/postgresql'");
    expect(conf).toContain("install -d -o postgres -g postgres -m 755 /var/log/postgresql");
    expect(conf).toContain("log_file_mode = 0644");
    expect(checkSql("self-hosted")).toContain("log_directory = /var/log/postgresql");
    expect(checkSql("self-hosted")).toContain("log_file_mode lets the collector read the log");
    // The container's own log/ directory is right as it is.
    const docker = visible(card, "docker").find((s) => s.id === "params-docker")!.code!.raw;
    expect(docker).not.toContain("log_directory");
    expect(checkSql("docker")).not.toContain("log_directory");
    expect(checkSql("docker")).toContain("log_file_mode lets the collector read the log");
  });

  it("gives a Windows collector a Windows log path and never the Linux field", () => {
    const configure = visible(card, "self-hosted").find((s) => s.id === "configure")!;
    const win = configure.variants!.find((v) => v.id === "windows-amd64") as RichCardStepVariant;
    expect(win.inputs!.map((i) => i.id)).toEqual(["winLogpath"]);
    expect(win.inputs![0].default).toBe(
      "C:\\Program Files\\PostgreSQL\\16\\data\\log\\postgresql-*.log",
    );
    expect(win.code.raw).toContain("include: [{winLogpath}]");
    expect(win.code.raw).not.toContain("{logpath}");
    expect(gt("dbmSources.pgParamsSelfHostedDesc")).toContain("pg_ctl restart");
  });
});

describe("each tab keeps its own endpoint and TLS choice", () => {
  const HOST_IDS: Record<PgHostingId, string> = {
    "self-hosted": "host",
    docker: "dockerHost",
    kubernetes: "k8sHost",
    rds: "rdsHost",
    aurora: "auroraHost",
    "cloud-sql": "cloudSqlHost",
    alloydb: "alloydbHost",
    azure: "azureHost",
  };

  it.each(TABS)("%s: the configure YAML and the installer read the tab's host input", (tab) => {
    const steps = visible(card, tab);
    const configure = steps.find((s) => s.id === sid(tab, "configure"))!;
    const yaml = firstCode(configure);
    expect(configure.inputs!.map((i) => i.id)).toContain(HOST_IDS[tab]);
    expect(yaml).toContain(`endpoint: {${HOST_IDS[tab]}}:{port}`);
    expect(yaml).toContain(`host={${HOST_IDS[tab]}} port={port}`);
    if (HOST_IDS[tab] !== "host") expect(yaml).not.toContain("{host}");
    const quick = steps.find((s) => s.id === sid(tab, "quick-install"));
    if (quick) expect(firstCode(quick)).toContain(`{flag:${HOST_IDS[tab]}}`);
  });

  it("uses sslmode=disable on the local tabs and require on the managed ones", () => {
    for (const tab of ["self-hosted", "docker", "kubernetes"] as PgHostingId[]) {
      const yaml = firstCode(visible(card, tab).find((s) => s.id === sid(tab, "configure"))!);
      expect(yaml).toContain("sslmode=disable");
      expect(yaml).not.toContain("sslmode=require");
      expect(yaml).toContain("insecure: true");
    }
    for (const tab of ["rds", "aurora", "cloud-sql", "alloydb", "azure"] as PgHostingId[]) {
      const yaml = firstCode(visible(card, tab).find((s) => s.id === sid(tab, "configure"))!);
      expect(yaml).toContain("sslmode=require");
      expect(yaml).not.toContain("sslmode=disable");
      expect(yaml).toContain("insecure_skip_verify: true");
      expect(yaml).not.toMatch(/insecure: true/);
    }
  });

  it("writes one merged file: metrics and both DBM pipelines", () => {
    const yaml = firstCode(visible(card, "rds").find((s) => s.id === "configure-rds")!);
    expect(yaml).toContain("\n  postgresql:\n");
    expect(yaml).toContain("otlphttp/openobserve:");
    expect(yaml).toContain("otlphttp/openobserve_dbm:");
    expect(yaml).toContain("    metrics:\n      receivers: [postgresql]");
    expect(yaml).toContain("logs/dbm_events:");
    // One credential pair for every receiver, so the run step sets two variables.
    expect(yaml).not.toContain("POSTGRESQL_PASSWORD");
    expect(yaml).toContain("${env:PGUSER}");
    expect(yaml).toContain("${env:PGPASS}");
  });
});

describe("pgDbmSetupConfig", () => {
  it("drops exactly the log-file receiver when no log path is given", () => {
    const withLog = pgDbmSetupConfig({ hostId: "host", logPathId: "logpath", sslmode: "disable" });
    const without = pgDbmSetupConfig({ hostId: "host", sslmode: "require" });
    expect(withLog).toContain("filelog/pg_deadlocks:");
    expect(withLog).toContain(
      "receivers: [sqlquery/pg_blocking, filelog/pg_deadlocks, sqlquery/pg_table_stats, sqlquery/pg_index_stats]",
    );
    expect(without).not.toContain("filelog/pg_deadlocks");
    expect(without).toContain(
      "receivers: [sqlquery/pg_blocking, sqlquery/pg_table_stats, sqlquery/pg_index_stats]",
    );
    // The events receiver and its pipeline survive either way: Activity and top queries need no log.
    for (const yaml of [withLog, without]) {
      expect(yaml).toContain("postgresql/dbm_events:");
      expect(yaml).toContain("db.server.query_sample: { enabled: true }");
    }
  });

  it("renames the host and log placeholders to the tab's inputs and leaves no bare {sslmode}", () => {
    const yaml = pgDbmSetupConfig({ hostId: "rdsHost", sslmode: "require" });
    expect(yaml).not.toContain("{host}");
    expect(yaml).not.toContain("{sslmode}");
    expect(yaml).not.toContain("{pgtls}");
    expect(yaml).toContain("'{rdsHost}'");
  });

  it("leaves the exported constants other cards and install.sh read unchanged", () => {
    expect(PG_DBM_CONFIG_YAML).toContain("sslmode=require");
    expect(PG_DBM_CONFIG_YAML).toContain("      insecure: true");
    expect(PG_DBM_CONFIG_YAML).not.toContain("{sslmode}");
    expect(PG_DBM_CONFIG_YAML).toContain("filelog/pg_deadlocks");
    expect(PG_DBM_CONFIG_YAML).not.toContain("otlphttp/openobserve:");
    expect(MYSQL_DBM_CONFIG_YAML).toContain(
      "receivers: [sqlquery/mysql_locks, filelog/mysql_deadlocks, sqlquery/mysql_table_stats, sqlquery/mysql_index_stats]",
    );
  });
});

describe("PG_DBM_PARAMS is the one source for every parameter rendering", () => {
  it("renders the same name and value into conf, docker, RDS, gcloud, az, CNPG and Bitnami", () => {
    const conf = pgParamsConf();
    const docker = pgParamsDockerFlags();
    const rds = JSON.parse(pgParamsRdsJson()) as {
      ParameterName: string;
      ParameterValue: string;
      ApplyMethod: string;
    }[];
    const gcloud = pgParamsGcloudFlags();
    const az = pgParamsAzCommands();
    const cnpg = pgParamsCnpgYaml();
    const bitnami = pgParamsBitnamiValues();
    const platform = PG_DBM_PARAMS.filter((p) => !p.platformPreloaded);
    expect(platform).toHaveLength(PG_DBM_PARAMS.length - 1);
    expect(rds).toHaveLength(platform.length);
    for (const p of PG_DBM_PARAMS) {
      const quoted = p.name === "shared_preload_libraries" ? `'${p.value}'` : p.value;
      expect(conf).toContain(`${p.name} = ${quoted}`);
      expect(docker).toContain(`-c ${p.name}=${p.value}`);
      if (p.platformPreloaded) {
        // Managed platforms and CNPG preload it themselves; only the chart needs it spelled out, on its own key.
        const uncommented = (s: string) =>
          s
            .split("\n")
            .filter((l) => !l.trim().startsWith("#"))
            .join("\n");
        for (const rendered of [gcloud, az, cnpg]) {
          expect(uncommented(rendered)).not.toContain(p.name);
        }
        expect(rds.find((r) => r.ParameterName === p.name)).toBeUndefined();
        expect(bitnami).toContain(`postgresqlSharedPreloadLibraries: "${BITNAMI_PRELOAD_VALUE}"`);
        expect(BITNAMI_PRELOAD_VALUE.split(",")).toContain(p.value);
        expect(bitnami).not.toContain(`${p.name} =`);
      } else {
        expect(bitnami).toContain(`    ${p.name} = ${quoted}`);
        expect(az).toContain(`--name ${p.name} --value ${p.value}`);
        const row = rds.find((r) => r.ParameterName === p.name)!;
        expect(row.ParameterValue).toBe(pgParamRdsValue(p));
        expect(row.ApplyMethod).toBe(p.restart ? "pending-reboot" : "immediate");
        expect(gcloud).toContain(`${p.name}=${p.value}`);
        expect(cnpg).toContain(`${p.name}: "${p.value}"`);
      }
    }
  });

  it("spells RDS booleans 0/1 and passes every other value through", () => {
    expect(pgParamRdsValue({ ...PG_DBM_PARAMS[0], value: "on" })).toBe("1");
    expect(pgParamRdsValue({ ...PG_DBM_PARAMS[0], value: "off" })).toBe("0");
    expect(pgParamRdsValue({ ...PG_DBM_PARAMS[0], value: "4096" })).toBe("4096");
  });

  it("marks the two parameters the pages cannot work without as required", () => {
    expect(PG_DBM_PARAMS.filter((p) => p.required).map((p) => p.name)).toEqual([
      "shared_preload_libraries",
      "track_activity_query_size",
    ]);
  });

  it("puts the preload line in the self-hosted conf exactly once", () => {
    expect(PG_DBM_SELF_HOSTED_CONF.match(/^shared_preload_libraries = /gm)).toHaveLength(1);
    expect(PG_DBM_SELF_HOSTED_CONF).toContain("track_activity_query_size = 4096");
    expect(PG_DBM_SELF_HOSTED_CONF).toContain(PG_DBM_LOGGING_CONF);
  });

  it("keeps the logging settings list and the conf text in step", () => {
    for (const s of PG_DBM_LOG_SETTINGS) {
      // The conf quotes strings and leaves numbers and booleans bare; the list carries bare values.
      expect(PG_DBM_LOGGING_CONF, `${s.name} differs between list and conf`).toMatch(
        new RegExp(`^${s.name} = '?${s.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'?$`, "m"),
      );
    }
  });
});

describe("the self-check names every FAIL's fix", () => {
  it.each(TABS)(
    "%s: every row is OK or FAIL, and the log rows appear only where a log exists",
    (tab) => {
      const sql = checkSql(tab);
      const rows = sql.match(/THEN 'OK' ELSE 'FAIL: [^']+' END/g) ?? [];
      expect(rows.length).toBeGreaterThanOrEqual(6);
      expect(sql).toContain("pg_has_role('{user}', 'pg_monitor', 'MEMBER')");
      expect(sql).toContain("track_activity_query_size')::int >= 4096");
      const hasLogRows = sql.includes("log_line_prefix matches the parser");
      expect(hasLogRows).toBe(LOG_TABS.includes(tab));
    },
  );
});

describe("the collector container variants are opt-in", () => {
  it("adds Docker and Kubernetes to the Postgres install, configure and run steps, in the tab's preferred order", () => {
    const self = visible(card, "self-hosted");
    const unix = ["linux-amd64", "linux-arm64", "darwin-arm64", "darwin-amd64", "windows-amd64"];
    for (const id of ["install", "configure", "run"]) {
      expect(variantIds(self.find((s) => s.id === id)!)).toEqual([...unix, "docker", "kubernetes"]);
    }
    expect(variantIds(visible(card, "docker").find((s) => s.id === "install-docker")!)[0]).toBe(
      "docker",
    );
    expect(
      variantIds(visible(card, "kubernetes").find((s) => s.id === "install-kubernetes")!)[0],
    ).toBe("kubernetes");
    // Configure and run follow the install step's selection without a second toggle.
    for (const tab of TABS) {
      for (const base of ["configure", "run"]) {
        const step = visible(card, tab).find((s) => s.id === sid(tab, base))!;
        expect(step.variantGroup).toBe("os");
        expect(step.variantToggle).toBe(false);
        expect(variantIds(step).sort()).toEqual([...unix, "docker", "kubernetes"].sort());
      }
    }
  });

  it("leaves every other card's variants exactly as before", () => {
    const unix = ["linux-amd64", "linux-arm64", "darwin-arm64", "darwin-amd64", "windows-amd64"];
    expect(variantIds(collectorInstallStep(gt))).toEqual(unix);
    expect(writeConfigVariants("x", SUBS).map((v) => v.id)).toEqual(unix);
    // Redis has no hosting tabs, so it shows the unchanged shared install step.
    const redis = redisCard(SUBS, gt);
    expect(redis.hostings).toBeUndefined();
    expect(variantIds(redis.steps.find((s) => s.id === "install")!)).toEqual(unix);
  });

  it("mounts the log directory into the Docker collector only where a log exists", () => {
    const run = (tab: PgHostingId) =>
      (
        visible(card, tab)
          .find((s) => s.id === sid(tab, "run"))!
          .variants!.find((v) => v.id === "docker") as RichCardStepVariant
      ).code.raw;
    expect(run("self-hosted")).toContain("$(dirname '{logpath}')");
    expect(run("self-hosted")).toContain("--network host");
    expect(run("docker")).toContain("$(dirname '{dockerLogpath}')");
    expect(run("rds")).not.toContain("dirname");
    expect(run("rds")).not.toContain("--network host");
  });

  // Host networking is Linux-only; a published port is reachable from any container through the gateway alias.
  it("reaches a Docker-hosted database through host.docker.internal from the collector container", () => {
    const docker = visible(card, "docker");
    const run = (
      docker
        .find((s) => s.id === "run-docker")!
        .variants!.find((v) => v.id === "docker") as RichCardStepVariant
    ).code.raw;
    expect(run).toContain("--add-host=host.docker.internal:host-gateway");
    expect(run).not.toContain("--network host");
    const configure = docker.find((s) => s.id === "configure-docker")!;
    const host = configure.inputs!.find((i) => i.id === "dockerHost")!;
    expect(host.default).toBe("host.docker.internal");
    expect(gt(host.helpKey!)).toContain("localhost");
  });
});

describe("where the collector runs is asked once, at the top", () => {
  const machineIds = card.machines!.map((m) => m.id);

  it.each(TABS)("%s: the picker's ids are exactly the install step's variant ids", (tab) => {
    const install = visible(card, tab).find((s) => s.id === sid(tab, "install"))!;
    expect(machineIds.sort()).toEqual(variantIds(install).sort());
  });

  it("offers the one-command path only where install.sh can run: Linux and macOS", () => {
    const modes = Object.fromEntries(card.machines!.map((m) => [m.id, m.modes]));
    expect(modes).toEqual({
      "linux-amd64": undefined,
      "linux-arm64": undefined,
      "darwin-arm64": undefined,
      "darwin-amd64": undefined,
      "windows-amd64": ["manual"],
      docker: ["manual"],
      kubernetes: ["manual"],
    });
  });

  it("tells every hosting where to put the collector", () => {
    for (const h of card.hostings!) {
      expect(h.placementHintKey, `${h.id} needs a placement hint`).toBeDefined();
    }
  });

  it("pre-selects the container that matches a Docker or Kubernetes hosting", () => {
    const def = Object.fromEntries(card.hostings!.map((h) => [h.id, h.defaultMachine]));
    expect(def.docker).toBe("docker");
    expect(def.kubernetes).toBe("kubernetes");
    for (const tab of TABS.filter((t) => t !== "docker" && t !== "kubernetes")) {
      expect(def[tab]).toBeUndefined();
    }
  });

  it.each(TABS)("%s: offers only machines the card and its install step both know", (tab) => {
    const offered = card.hostings!.find((h) => h.id === tab)!.machines ?? machineIds;
    const install = visible(card, tab).find((s) => s.id === sid(tab, "install"))!;
    expect(new Set(offered).size).toBe(offered.length);
    for (const id of offered) {
      expect(machineIds).toContain(id);
      expect(variantIds(install)).toContain(id);
    }
  });

  it("lists the matching container first on the Docker and Kubernetes tabs", () => {
    const offered = Object.fromEntries(card.hostings!.map((h) => [h.id, h.machines]));
    expect(offered.docker?.[0]).toBe("docker");
    expect(offered.kubernetes?.[0]).toBe("kubernetes");
  });

  it("offers a Kubernetes collector only where the database can be reached from a cluster", () => {
    const offered = Object.fromEntries(card.hostings!.map((h) => [h.id, h.machines]));
    expect(offered["self-hosted"]).not.toContain("kubernetes");
    expect(offered.docker).not.toContain("kubernetes");
    for (const tab of TABS.filter((t) => !["self-hosted", "docker", "kubernetes"].includes(t))) {
      expect(offered[tab]).toBeUndefined();
    }
  });

  it("carries the install step's labels and icons, so the picker and the step show the same machines", () => {
    const install = visible(card, "self-hosted").find((s) => s.id === "install")!;
    for (const m of card.machines!) {
      const v = install.variants!.find((x) => x.id === m.id)!;
      expect(m.label).toBe(v.label);
      expect(m.icon).toBe(v.icon);
    }
  });
});

describe("the role step", () => {
  it.each(TABS)("%s: creates the role, grants pg_monitor and the extension in one block", (tab) => {
    const prepare = visible(card, tab).find((s) => s.id === sid(tab, "prepare"))!;
    expect(prepare.inputs!.map((i) => i.id)).toEqual(["user", "database"]);
    expect(prepare.inputs![1].helpKey).toBe("dbmSources.pgDatabaseHelp");
    for (const v of prepare.variants as RichCardStepVariant[]) {
      expect(v.code.raw).toContain("CREATE ROLE {user} WITH LOGIN PASSWORD 'change-me';");
      expect(v.code.raw).toContain("GRANT pg_monitor TO {user};");
      expect(v.code.raw).toContain("CREATE EXTENSION IF NOT EXISTS pg_stat_statements;");
      // The write-plan privilege is offered, commented, never granted silently.
      expect(v.code.raw).toContain("-- GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES");
      // The optional grant belongs in the monitored database, after the extension in postgres.
      expect(v.code.raw.indexOf("-- \\c {database}")).toBeGreaterThan(
        v.code.raw.indexOf("CREATE EXTENSION"),
      );
    }
    expect(String(prepare.note)).toContain("failed to explain statement: permission denied");
  });

  it("connects self-hosted psql with the host and port the later steps use", () => {
    const psql = visible(card, "self-hosted")
      .find((s) => s.id === "prepare")!
      .variants!.find((v) => v.id === "psql") as RichCardStepVariant;
    expect(psql.code.raw).toContain("psql -h {host} -p {port} -U postgres -d postgres <<'SQL'\n");
    expect(psql.inputs!.map((i) => i.id)).toEqual(["host", "port"]);
    expect(psql.inputs![0].helpKey).toBe("dbmSources.pgHostIdentityHelp");
  });

  it("names the host as the instance identity on the tabs that default to a local alias", () => {
    const hostHelp = (tab: string, id: string) =>
      visible(card, tab)
        .find((s) => s.id === sid(tab, "configure"))!
        .inputs!.find((i) => i.id === id)!.helpKey;
    expect(hostHelp("self-hosted", "host")).toBe("dbmSources.pgHostIdentityHelp");
    expect(hostHelp("docker", "dockerHost")).toBe("dbmSources.pgDockerHostHelp");
  });

  // The receiver reads server top queries from the postgres database whatever `databases:` lists.
  it.each(TABS)("%s: every shell runs the role and check SQL in the postgres database", (tab) => {
    for (const base of ["prepare", "check"]) {
      const step = visible(card, tab).find((s) => s.id === sid(tab, base))!;
      const shell = (step.variants as RichCardStepVariant[]).find((v) => v.id !== "sql-client")!;
      expect(shell.code.raw.split("\n")[0]).toMatch(/(-d |dbname=)postgres[ "]/);
      expect(shell.code.raw.split("\n")[0]).not.toContain("{database}");
    }
  });

  it("connects the managed tabs over TLS with the admin login", () => {
    const psql = visible(card, "rds")
      .find((s) => s.id === "prepare-rds")!
      .variants!.find((v) => v.id === "psql") as RichCardStepVariant;
    expect(psql.code.raw).toContain(
      'psql "host={rdsHost} port={port} dbname=postgres user={adminUser} sslmode=require"',
    );
    expect(psql.inputs!.map((i) => i.id)).toEqual(["rdsHost", "port", "adminUser"]);
  });
});

describe("what the rig proved is written where the user acts on it", () => {
  it.each(TABS)("%s: the installer connects with the tab's own sslmode", (tab) => {
    const quick = visible(card, tab).find((s) => s.id === sid(tab, "quick-install"));
    if (!quick) return;
    expect(quick.descriptionKey).toBe("ingestion.setupCard.dbQuickInstallDesc");
    const mode = LOG_TABS.includes(tab) ? "disable" : "require";
    for (const v of variants(quick)) {
      expect(v.code.raw).toContain(`--sslmode=${mode}`);
      expect(v.code.raw).not.toContain(`--sslmode=${mode === "disable" ? "require" : "disable"}`);
    }
  });

  it("tells Docker Desktop users the volume path mounts empty", () => {
    const configure = visible(card, "docker").find((s) => s.id === "configure-docker")!;
    const logInput = variantInput(configure, "docker", "dockerLogpath");
    expect(logInput.helpKey).toBe("dbmSources.dbmPgDockerLogPathHelp");
    expect(gt(logInput.helpKey!)).toContain("Docker Desktop");
    expect(gt(logInput.helpKey!)).toContain("./pgdata/log/postgresql-*.log");
  });

  it.each(["verify-dbm", "verify-dbm-network"])(
    "%s: names the receiver's own EXPLAIN noise as ignorable",
    (id) => {
      const verify = card.steps.find((s) => s.id === id)!;
      expect(String(verify.note)).toContain("failed to explain statement");
      expect(String(verify.note)).toContain("ignore it");
      expect(String(verify.note)).toContain("Enterprise");
    },
  );
});

describe("the role name travels from step 1 to every command that needs it", () => {
  it.each(TABS)("%s: the run command and the self-check read {user}", (tab) => {
    const steps = visible(card, tab);
    const run = steps.find((s) => s.id === sid(tab, "run"))!;
    for (const v of variants(run)) expect(v.code.raw, v.id).toContain("{user}");
    for (const v of variants(run)) expect(v.code.raw, v.id).not.toContain("myuser");
    expect(checkSql(tab)).toContain("rolname = '{user}'");
    expect(checkSql(tab)).not.toContain("myuser");
  });

  it("uses one visible password placeholder everywhere", () => {
    for (const s of card.steps)
      for (const v of variants(s))
        expect(v.code.raw, `${s.id}/${v.id}`).not.toContain("mypassword");
  });
});

describe("the self-check runs in the same shell as the role step", () => {
  it.each(TABS)(
    "%s: offers the hosting's shell and a SQL client, and streams the script on stdin",
    (tab) => {
      const prepare = visible(card, tab).find((s) => s.id === sid(tab, "prepare"))!;
      const check = visible(card, tab).find((s) => s.id === sid(tab, "check"))!;
      expect(variantIds(check)).toEqual(variantIds(prepare));
      const shell = variants(check)[0];
      // psql -c prints only the last statement's result; a heredoc shows every row of a multi-query check.
      expect(shell.code.raw).toContain("<<'SQL'\n");
      expect(shell.code.raw.trimEnd().endsWith("\nSQL")).toBe(true);
      // The quoted delimiter keeps the body literal, but a stray double quote would still read as a shell quote to a reader.
      expect(shell.code.raw.split("<<'SQL'\n")[1]).not.toContain('"');
      expect(variants(check)[1].code.lang).toBe("sql");
    },
  );

  it("names the database namespace on the Kubernetes tab", () => {
    const k8s = visible(card, "kubernetes");
    for (const id of ["prepare-kubernetes", "check-kubernetes"]) {
      const kubectl = variants(k8s.find((s) => s.id === id)!).find((v) => v.id === "kubectl")!;
      expect(kubectl.code.raw).toContain(
        "kubectl -n {pgNamespace} exec -i {pgPod} -- psql -U postgres -d postgres",
      );
      expect(kubectl.inputs!.map((i) => i.id)).toEqual(["pgNamespace", "pgPod"]);
    }
  });
});

describe("the collector keeps running after the terminal closes", () => {
  it.each(LOG_TABS)("%s: offers a collapsed systemd unit for Linux collectors only", (tab) => {
    const service = visible(card, tab).find((s) => s.id === sid(tab, "run-service"))!;
    expect(service.collapsed).toBe(true);
    expect(service.mode).toBe("manual");
    expect(service.variantGroup).toBe("os");
    expect(variantIds(service)).toEqual(["linux-amd64", "linux-arm64"]);
    const unit = variants(service)[0].code.raw;
    expect(unit).toContain("EnvironmentFile=/etc/otelcol-postgres.env");
    expect(unit).toContain(
      "ExecStart=/usr/local/bin/otelcol-contrib --config /etc/otelcol-postgres/config.yaml",
    );
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("install -m 600 /dev/stdin /etc/otelcol-postgres.env");
    expect(unit).toContain("systemctl enable --now otelcol-postgres");
    expect(gt(service.descriptionKey!)).toContain("launchd");
  });

  it.each(NETWORK_TABS)(
    "%s: has no service step, the collector is not on the database host",
    (tab) => {
      expect(ids(tab)).not.toContain(sid(tab, "run-service"));
    },
  );
});

describe("the last step opens the pages it names", () => {
  const ROUTES: Record<string, string> = {
    activity: "/infra/databases/activity",
    queries: "/infra/databases/queries",
    blocking: "/infra/databases/blocking",
    deadlocks: "/infra/databases/deadlocks",
    "table-health": "/infra/databases/table-health",
  };

  it("links every DBM page, and Deadlocks only where a log is read", () => {
    const log = card.steps.find((s) => s.id === "verify-dbm")!;
    const network = card.steps.find((s) => s.id === "verify-dbm-network")!;
    expect(log.pills).toBeUndefined();
    expect(log.links!.map((l) => [l.id, l.to])).toEqual(Object.entries(ROUTES));
    expect(network.links!.map((l) => l.id)).toEqual([
      "activity",
      "queries",
      "blocking",
      "table-health",
    ]);
    expect(gt(log.titleKey!)).toContain("deadlocks");
    expect(gt(network.titleKey!)).not.toContain("deadlocks");
    expect(gt(network.titleKey!)).toContain("table health");
  });

  it("says what the card now does, and no longer 'pick your platform' under the install step", () => {
    expect(String(card.provider.tagline)).toContain("Database Monitoring");
    for (const tab of TABS) {
      const install = visible(card, tab).find((s) => s.id === sid(tab, "install"))!;
      expect(install.descriptionKey).toBe("dbmSources.pgCollectorInstallDesc");
    }
  });
});

describe("Azure ships its server log through Diagnostic Settings", () => {
  const azure = visible(card, "azure");
  const params = azure.find((s) => s.id === "azure-logs-params")!;
  const deploy = azure.find((s) => s.id === "azure-logs-deploy")!;

  it("fills the card's own URL and org into the deployment parameters", () => {
    const code = firstCode(deploy);
    expect(code).toContain(`o2Endpoint=${SUBS.url}`);
    expect(code).toContain(`o2Organization=${SUBS.org}`);
    expect(code).not.toMatch(/\{(url|org|token)\}/);
  });

  it("offers the two pipeline steps on the Azure tab only, right after the parameters", () => {
    for (const tab of TABS.filter((t) => t !== "azure")) {
      expect(ids(tab)).not.toEqual(expect.arrayContaining(AZURE_LOG_STEPS));
    }
    const order = ids("azure");
    expect(order.indexOf("azure-logs-params")).toBe(order.indexOf("verify") + 1);
    expect(order.indexOf("azure-logs-deploy")).toBe(order.indexOf("azure-logs-params") + 1);
    expect(order.indexOf("verify-dbm")).toBe(order.indexOf("azure-logs-deploy") + 1);
    expect(params.collapsed).toBe(true);
    expect(deploy.collapsed).toBe(true);
  });

  it("preloads and restarts before any auto_explain parameter, and appends to the preload list", () => {
    const code = params.code!.raw;
    const restart = code.indexOf("flexible-server restart");
    expect(code).toContain("--name shared_preload_libraries");
    expect(code).toContain("--query value -o tsv),auto_explain");
    expect(restart).toBeGreaterThan(0);
    for (const p of PG_AZURE_LOG_PARAMS) {
      expect(code.indexOf(`--name ${p.name} --value ${p.value}`)).toBeGreaterThan(restart);
    }
  });

  it("deploys the published template against the tab's server and opens the portal form", () => {
    const code = deploy.code!.raw;
    expect(code).toContain(`--template-uri ${AZURE_PG_LOGS_TEMPLATE_URL}`);
    expect(code).toContain("flexible-server show -g {azureRg} -n {azureServer} --query id");
    expect(deploy.inputs!.map((i) => i.id)).toEqual(["azureLogsRg", "azureLocation"]);
    expect(deploy.links).toEqual([
      { id: "deploy-to-azure", label: "Deploy to Azure", href: AZURE_PG_LOGS_PORTAL_URL },
    ]);
    expect(AZURE_PG_LOGS_PORTAL_URL).toContain(encodeURIComponent(AZURE_PG_LOGS_TEMPLATE_URL));
    expect(card.docLinks!.some((l) => l.url.includes("azure_postgresql_flexible_server"))).toBe(
      true,
    );
  });

  it("promises deadlocks on the Azure tab now that a log route exists", () => {
    const verify = azure.find((s) => s.id === "verify-dbm")!;
    expect(verify.links!.map((l) => l.id)).toContain("deadlocks");
    expect(azure.map((s) => s.id)).not.toContain("verify-dbm-network");
    expect(gt(card.hostings!.find((h) => h.id === "azure")!.descriptionKey!)).toContain("pipeline");
    expect(azure.map((s) => s.id)).not.toContain("dbm-auto-explain");
  });
});

describe("every tab says what it collects and what it cannot", () => {
  const SIGNALS = [
    "metrics",
    "activity",
    "top-queries",
    "blocked-queries",
    "table-health",
    "deadlocks",
    "slow-statements",
    "executed-plans",
  ];
  const LOG_ONLY = ["deadlocks", "slow-statements", "executed-plans"];
  const coverage = (tab: PgHostingId) => card.hostings!.find((h) => h.id === tab)!.coverage!;
  const states = (tab: PgHostingId) =>
    Object.fromEntries(coverage(tab).map((c) => [c.id, c.state]));

  it.each(TABS)("%s lists the eight signals in page order", (tab) => {
    expect(coverage(tab).map((c) => c.id)).toEqual(SIGNALS);
    for (const c of coverage(tab)) expect(c.labelKey).toBeDefined();
  });

  it.each(LOG_TABS)("%s collects everything", (tab) => {
    expect(Object.values(states(tab)).every((s) => s === "yes")).toBe(true);
  });

  it("marks the log signals unavailable where no collector can read the log, with the reason", () => {
    for (const tab of ["kubernetes", "rds", "aurora", "cloud-sql", "alloydb"] as PgHostingId[]) {
      const s = states(tab);
      for (const id of SIGNALS) expect(s[id]).toBe(LOG_ONLY.includes(id) ? "no" : "yes");
    }
    expect(coverage("kubernetes").find((c) => c.id === "deadlocks")!.whyKey).toBe(
      "dbmSources.pgCoverageWhyK8s",
    );
    const rdsPlans = coverage("rds").find((c) => c.id === "executed-plans")!;
    expect(rdsPlans.why).toContain("RDS");
    expect(rdsPlans.why).toContain("estimated plans");
    expect(coverage("alloydb").find((c) => c.id === "deadlocks")!.why).toContain("AlloyDB");
  });

  it("marks the log signals optional on Azure, pointing at the pipeline section", () => {
    const s = states("azure");
    for (const id of SIGNALS) expect(s[id]).toBe(LOG_ONLY.includes(id) ? "optional" : "yes");
    expect(coverage("azure").find((c) => c.id === "slow-statements")!.whyKey).toBe(
      "dbmSources.pgCoverageWhyAzure",
    );
  });

  it("names executed plans among what the log file provides on every hosting description", () => {
    for (const tab of TABS) {
      expect(gt(card.hostings!.find((h) => h.id === tab)!.descriptionKey!)).toContain(
        "executed plans",
      );
    }
  });

  it("tells the installer variants apart by the pages they fill, with the no-log caveat only where it applies", () => {
    for (const tab of TABS) {
      const quick = visible(card, tab).find((s) => s.id === sid(tab, "quick-install"));
      if (!quick) continue;
      const note = (id: string) => String(variants(quick).find((v) => v.id === id)!.note);
      expect(note("metrics")).toContain("Metrics only");
      expect(note("metrics")).toContain("No Database Monitoring pages");
      const dbm = note("metrics-dbm");
      for (const page of ["Activity, Queries", "Blocked queries", "Table health", "executed plans"])
        expect(dbm).toContain(page);
      if (LOG_TABS.includes(tab)) {
        expect(dbm).not.toContain("tails no log");
      } else {
        expect(dbm).toContain("tails no log (`--log-path=none`)");
        expect(dbm.includes("Azure log pipeline section")).toBe(tab === "azure");
      }
    }
  });

  it("lists receiver → page in the configure step, naming the log receiver only where it tails one", () => {
    for (const tab of TABS) {
      const configure = visible(card, tab).find((s) => s.id === sid(tab, "configure"))!;
      const desc = gt(configure.descriptionKey!);
      for (const part of [
        "`postgresql` (Metrics)",
        "(Activity, Queries)",
        "(Blocked queries)",
        "(Table health)",
      ])
        expect(desc).toContain(part);
      expect(desc.includes("filelog/pg_deadlocks")).toBe(LOG_TABS.includes(tab));
      expect(desc.includes("not collected here")).toBe(!LOG_TABS.includes(tab));
    }
  });
});

describe("the fixes the Postgres regression run proved on the rig", () => {
  /** Every single-quoted SQL literal in the check, with doubled quotes kept inside it. */
  const literalsBalanced = (sql: string) =>
    sql
      .split("\n")
      .filter((l) => l.startsWith("SELECT '"))
      .every((l) => (l.match(/'/g) ?? []).length % 2 === 0);

  it.each(TABS)("%s: escapes quotes inside check labels and fixes, so the check parses", (tab) => {
    expect(literalsBalanced(checkSql(tab))).toBe(true);
  });

  it("doubles the quotes in the self-hosted log_directory fix text", () => {
    expect(checkSql("self-hosted")).toContain(
      "set log_directory = ''/var/log/postgresql'' so the collector''s log path is right",
    );
  });

  it.each(TABS)("%s: checks the extension in the postgres database the receiver reads", (tab) => {
    expect(PG_TOP_QUERY_DATABASE).toBe("postgres");
    const sql = checkSql(tab);
    expect(sql.split("\n")[0]).toContain("Run in the postgres database");
    expect(sql).toContain(
      "current_database() = 'postgres' AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements')",
    );
  });

  it("keeps the monitored database in the receivers while the role step runs in postgres", () => {
    const yaml = pgDbmSetupConfig({ hostId: "host", logPathId: "logpath", sslmode: "disable" });
    expect(yaml).toContain("databases:\n      - {database}");
  });

  it.each(LOG_TABS)("%s: accepts the auto_explain step's log_line_prefix", (tab) => {
    const autoExplainPrefix = PG_DBM_AUTO_EXPLAIN_CONF.match(/^log_line_prefix = '(.*)'$/m)![1];
    expect(PG_DBM_LOG_LINE_PREFIXES).toContain(autoExplainPrefix);
    expect(PG_DBM_LOG_LINE_PREFIXES).toContain(PG_DBM_LOG_SETTINGS[0].value);
    for (const prefix of PG_DBM_LOG_LINE_PREFIXES) expect(checkSql(tab)).toContain(`'${prefix}'`);
  });

  // Verified on the rig: the image creates log/ 0700 and files 0600 for uid 999, and the contrib image runs as 10001.
  it("opens the Docker tab's log to a collector that does not run as root", () => {
    const run = (tab: PgHostingId) =>
      (
        visible(card, tab)
          .find((s) => s.id === sid(tab, "run"))!
          .variants!.find((v) => v.id === "docker") as RichCardStepVariant
      ).code.raw;
    for (const tab of TABS) expect(run(tab)).not.toContain("--user");
    const params = visible(card, "docker").find((s) => s.id === "params-docker")!.code!.raw;
    expect(params).toContain("  -c log_file_mode=0644\n");
    expect(params.trim().split("\n").pop()).toBe(
      "until docker exec postgres sh -c 'chmod 755 /var/lib/postgresql/data/log && chmod 644 /var/lib/postgresql/data/log/*.log' 2>/dev/null; do sleep 1; done",
    );
  });

  it.each(TABS)("%s: enables the receiver's off-by-default health metrics", (tab) => {
    const configure = visible(card, tab).find((s) => s.id === sid(tab, "configure"))!;
    for (const v of variants(configure).filter((x) => x.code)) {
      for (const m of ["postgresql.blks_hit", "postgresql.blks_read", "postgresql.deadlocks"]) {
        expect(v.code.raw).toContain(`      ${m}:\n        enabled: true`);
      }
    }
  });
});
