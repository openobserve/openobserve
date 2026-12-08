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
  PG_DBM_CONFIG_YAML,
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
} from "./dbmShared";
import { collectorInstallStep, writeConfigVariants } from "./otelShared";
import postgresCard, { type PgHostingId } from "./postgres";
import mysqlCard from "./mysql";

const SUBS = { url: "https://test.openobserve.ai", org: "test-org", token: "dGVzdEB0b2tlbg==" };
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
    const check = LOG_TABS.includes(tab) ? "check-logs" : "check";
    const expected = [
      sid(tab, "prepare"),
      sid(tab, "params"),
      ...(LOG_TABS.includes(tab) ? ["dbm-auto-explain"] : []),
      check,
      ...(auto ? [sid(tab, "quick-install")] : []),
      sid(tab, "install"),
      sid(tab, "configure"),
      sid(tab, "run"),
      "verify",
      LOG_TABS.includes(tab) ? "verify-dbm" : "verify-dbm-network",
    ];
    expect(ids(tab)).toEqual(expected);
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
    expect(steps.map((s) => s.id)).not.toContain("check-logs");
    const configure = steps.find((s) => s.id === sid(tab, "configure"))!;
    expect(configure.inputs!.map((i) => i.id)).not.toEqual(expect.arrayContaining(["logpath"]));
    const yaml = firstCode(configure);
    expect(yaml).not.toContain("filelog/pg_deadlocks");
    expect(yaml).not.toContain("{logpath}");
    expect(yaml).not.toContain("{dockerLogpath}");
    const quick = steps.find((s) => s.id === sid(tab, "quick-install"));
    if (quick) {
      const dbm = quick.variants!.find((v) => v.id === "metrics-dbm") as RichCardStepVariant;
      expect(dbm.code.raw).not.toContain("--log-path");
      expect(dbm.inputs).toBeUndefined();
    }
    const verify = steps.find((s) => s.id === "verify-dbm-network")!;
    expect(verify.pills).not.toContain("Deadlocks");
    expect(verify.descriptionKey).toBe("ingestion.setupCard.dbmVerifyNetworkDesc");
  });

  it.each(LOG_TABS)("%s: tails the log with its own path input", (tab) => {
    const steps = visible(card, tab);
    const configure = steps.find((s) => s.id === sid(tab, "configure"))!;
    const logInput = configure.inputs!.find((i) => i.id.toLowerCase().includes("logpath"))!;
    expect(logInput).toBeDefined();
    expect(firstCode(configure)).toContain(`include: [{${logInput.id}}]`);
    // The auto installer's path field is the same input, so one typed path serves both modes.
    const quick = steps.find((s) => s.id === sid(tab, "quick-install"))!;
    const dbm = quick.variants!.find((v) => v.id === "metrics-dbm") as RichCardStepVariant;
    expect(dbm.inputs!.map((i) => i.id)).toEqual([logInput.id]);
    expect(dbm.code.raw).toContain(`{flag:${logInput.id}}`);
    expect(steps.find((s) => s.id === "verify-dbm")!.pills).toContain("Deadlocks");
  });

  it("gives the Docker tab the data-volume log path, not the distro's", () => {
    const configure = visible(card, "docker").find((s) => s.id === "configure-docker")!;
    const logInput = configure.inputs!.find((i) => i.id === "dockerLogpath")!;
    expect(logInput.default).toBe("/var/lib/docker/volumes/pgdata/_data/log/postgresql-*.log");
    const self = visible(card, "self-hosted").find((s) => s.id === "configure")!;
    expect(self.inputs!.find((i) => i.id === "logpath")!.default).toBe(
      "/var/log/postgresql/postgresql*.log",
    );
  });
});

describe("each tab keeps its own endpoint and TLS choice", () => {
  const HOST_IDS: Record<PgHostingId, string> = {
    "self-hosted": "host",
    docker: "host",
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
      const check = visible(card, tab).find((s) => s.id === "check" || s.id === "check-logs")!;
      const sql = check.code!.raw;
      const rows = sql.match(/THEN 'OK' ELSE 'FAIL: [^']+' END/g) ?? [];
      expect(rows.length).toBeGreaterThanOrEqual(6);
      expect(sql).toContain("pg_has_role('myuser', 'pg_monitor', 'MEMBER')");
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
    const mysql = mysqlCard(SUBS, gt);
    expect(mysql.hostings).toBeUndefined();
    expect(variantIds(mysql.steps.find((s) => s.id === "install")!)).toEqual(unix);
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
    for (const v of prepare.variants as RichCardStepVariant[]) {
      expect(v.code.raw).toContain("CREATE ROLE myuser WITH LOGIN PASSWORD 'mypassword';");
      expect(v.code.raw).toContain("GRANT pg_monitor TO myuser;");
      expect(v.code.raw).toContain("CREATE EXTENSION IF NOT EXISTS pg_stat_statements;");
      // The write-plan privilege is offered, commented, never granted silently.
      expect(v.code.raw).toContain("-- GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES");
    }
    expect(String(prepare.note)).toContain("failed to explain statement: permission denied");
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
  it.each(LOG_TABS)(
    "%s: the installer step says it needs SSL on the server, before the command",
    (tab) => {
      const quick = visible(card, tab).find((s) => s.id === sid(tab, "quick-install"))!;
      expect(quick.descriptionKey).toBe("ingestion.setupCard.pgQuickInstallSslDesc");
    },
  );

  it("keeps the shared installer description where the card itself connects with SSL", () => {
    for (const tab of NETWORK_TABS) {
      const quick = visible(card, tab).find((s) => s.id === sid(tab, "quick-install"));
      if (quick) expect(quick.descriptionKey).toBe("ingestion.setupCard.dbQuickInstallDesc");
    }
  });

  it("tells Docker Desktop users the volume path mounts empty", () => {
    const configure = visible(card, "docker").find((s) => s.id === "configure-docker")!;
    const logInput = configure.inputs!.find((i) => i.id === "dockerLogpath")!;
    expect(logInput.helpKey).toBe("ingestion.setupCard.dbmPgDockerLogPathHelp");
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
