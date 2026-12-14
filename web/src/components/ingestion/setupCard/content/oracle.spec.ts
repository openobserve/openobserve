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

import type {
  RichCardContent,
  RichCardStep,
  RichCardStepVariant,
  RichCardStepVariantGroup,
} from "../types";
import { DBM_SECTION_PREPARE, DBM_SECTION_VERIFY } from "./dbmCard";
import oracleCard, {
  ORACLE_ADB_VIEWS,
  ORACLE_CDB_VIEWS,
  ORACLE_LOCAL_VIEWS,
  ORACLE_RDS_VIEWS,
  type OracleHostingId,
  oracleAdbCheckSql,
  oracleAdbPrepareSql,
  oracleCdbPrepareSql,
  oracleCheckSql,
  oracleCollectorConfig,
  oracleLocalPrepareSql,
  oracleRdsPrepareSql,
  sqlplusScript,
} from "./oracle";

const SUBS = { url: "https://test.openobserve.ai", org: "test-org", token: "test-ingest-token" };
const card = oracleCard(SUBS, gt);

const TABS: OracleHostingId[] = ["self-hosted", "docker", "kubernetes", "rds", "autonomous"];
const LAYOUT_TABS: OracleHostingId[] = ["self-hosted", "docker", "kubernetes"];

const visible = (c: RichCardContent, tab: OracleHostingId): RichCardStep[] =>
  c.steps.filter((s) => !s.hostings || s.hostings.includes(tab));
const ids = (tab: OracleHostingId) => visible(card, tab).map((s) => s.id);
const sid = (tab: OracleHostingId, base: string) =>
  tab === "self-hosted" ? base : `${base}-${tab}`;
const step = (tab: OracleHostingId, base: string) =>
  visible(card, tab).find((s) => s.id === sid(tab, base))!;
const group = (s: RichCardStep, id: string) =>
  s.variants!.find((v) => v.id === id) as RichCardStepVariantGroup;
const leaf = (s: RichCardStep, id: string) =>
  s.variants!.find((v) => v.id === id) as RichCardStepVariant;
const codeOf = (s: RichCardStep, id: string) => leaf(s, id).code.raw;

describe("Oracle card — hosting tabs", () => {
  it("offers self-hosted, Docker, Kubernetes, RDS and Autonomous Database, each described", () => {
    expect(card.hostings!.map((h) => h.id)).toEqual(TABS);
    for (const h of card.hostings!) {
      expect(h.descriptionKey, h.id).toBeDefined();
      expect(h.placementHintKey, h.id).toBeDefined();
      expect(h.icon, h.id).toBeTruthy();
    }
  });

  it.each(TABS)("%s: user → check → collector → verify, in that order", (tab) => {
    expect(ids(tab)).toEqual([
      sid(tab, "prepare"),
      sid(tab, "check"),
      sid(tab, "install"),
      sid(tab, "configure"),
      sid(tab, "run"),
      sid(tab, "run-service"),
      "verify",
      "app-queries",
    ]);
  });

  it("tags every step with a section, prepare first and verify last", () => {
    for (const tab of TABS) {
      const steps = visible(card, tab);
      expect(steps.every((s) => s.sectionKey)).toBe(true);
      expect(steps[0].sectionKey).toBe(DBM_SECTION_PREPARE);
      expect(steps.at(-1)!.sectionKey).toBe(DBM_SECTION_VERIFY);
    }
  });

  it("has no Auto path: the one-command installer has no Oracle receiver", () => {
    expect(card.setupModes).toBeUndefined();
    expect(card.steps.some((s) => s.id.startsWith("quick-install"))).toBe(false);
  });

  it("opens the Docker and Kubernetes tabs on their own collector place", () => {
    const tab = (id: string) => card.hostings!.find((h) => h.id === id)!;
    expect(tab("docker").defaultMachine).toBe("docker");
    expect(tab("kubernetes").defaultMachine).toBe("kubernetes");
    expect(tab("self-hosted").machines).not.toContain("kubernetes");
  });
});

describe("Oracle card — coverage says what the backend actually fills", () => {
  const chips = (tab: OracleHostingId) =>
    Object.fromEntries(
      card.hostings!.find((h) => h.id === tab)!.coverage!.map((c) => [c.id, c.state]),
    );

  it.each(TABS)("%s: metrics and app queries yes, every server-side page no", (tab) => {
    expect(chips(tab)).toEqual({
      metrics: "yes",
      "app-queries": "yes",
      activity: "no",
      "top-queries": "no",
      "blocked-queries": "no",
      deadlocks: "no",
      "table-health": "no",
    });
  });

  it("explains every 'no' as a follow-up", () => {
    for (const h of card.hostings!)
      for (const c of h.coverage!.filter((x) => x.state === "no"))
        expect(c.whyKey).toBe("dbmSources.oracle.whyFollowUp");
  });

  it("enables no receiver event the backend would drop", () => {
    const yaml = oracleCollectorConfig({ hostId: "host", portId: "port", serviceId: "service" });
    expect(yaml).not.toMatch(/db\.server\.(query_sample|top_query)/);
    expect(yaml).not.toContain("logs:");
  });
});

describe("Oracle card — least-privilege grants", () => {
  it("never grants CONNECT, RESOURCE, DBA or a catalog role", () => {
    for (const sql of [
      oracleCdbPrepareSql(),
      oracleLocalPrepareSql(),
      oracleRdsPrepareSql(),
      oracleAdbPrepareSql(),
    ]) {
      expect(sql).not.toMatch(/\b(CONNECT|RESOURCE|DBA|SELECT_CATALOG_ROLE|SELECT ANY)\b\s*(TO|,)/);
      expect(sql).toContain("GRANT CREATE SESSION TO");
    }
  });

  it("CDB root: a container-wide common user that sees every PDB's rows", () => {
    const sql = oracleCdbPrepareSql();
    expect(sql).toContain('CREATE USER {user} IDENTIFIED BY "change-me" CONTAINER=ALL;');
    for (const v of ORACLE_CDB_VIEWS)
      expect(sql).toContain(`GRANT SELECT ON ${v} TO {user} CONTAINER=ALL;`);
    expect(sql).toContain("ALTER USER {user} SET CONTAINER_DATA=ALL CONTAINER=CURRENT;");
    expect(ORACLE_CDB_VIEWS).toContain("V_$CON_SYSSTAT");
    expect(ORACLE_CDB_VIEWS).not.toContain("V_$SYSSTAT");
  });

  it("local: one PDB or a non-CDB, switching container only from a SYSDBA shell", () => {
    const shell = oracleLocalPrepareSql({ pdbId: "pdbName" });
    expect(shell).toContain("ALTER SESSION SET CONTAINER = {pdbName};");
    expect(oracleLocalPrepareSql()).not.toContain("ALTER SESSION");
    expect(shell).not.toContain("CONTAINER=ALL");
    for (const v of ORACLE_LOCAL_VIEWS) expect(shell).toContain(`GRANT SELECT ON ${v} TO {user};`);
  });

  it("RDS: every view through rdsadmin with an upper-case grantee", () => {
    const sql = oracleRdsPrepareSql();
    for (const v of ORACLE_RDS_VIEWS)
      expect(sql).toContain(
        `EXEC rdsadmin.rdsadmin_util.grant_sys_object(p_obj_name => '${v}', p_grantee => UPPER('{dbUser}'), p_privilege => 'SELECT');`,
      );
    expect(sql).not.toMatch(/GRANT SELECT ON/);
  });

  it("Autonomous Database: grants through the V$ synonyms, plus the OCI hosting probe's views", () => {
    const sql = oracleAdbPrepareSql();
    expect(sql).toContain("GRANT SELECT ON V$SESSION TO {dbUser};");
    expect(sql).not.toContain("V_$");
    expect(ORACLE_ADB_VIEWS).toContain("CDB_SERVICES");
  });

  it("keeps passwords out of the collector config", () => {
    for (const tab of TABS) {
      const yaml = codeOf(step(tab, "configure"), "linux-amd64");
      expect(yaml).not.toContain("change-me");
      expect(yaml).toContain("${env:ORACLE_PASSWORD}");
    }
  });
});

describe("Oracle card — CDB or local layout", () => {
  it.each(LAYOUT_TABS)("%s: the prepare and check steps share one layout pick", (tab) => {
    const prepare = step(tab, "prepare");
    const check = step(tab, "check");
    expect(prepare.variants!.map((v) => v.id)).toEqual(["cdb", "local"]);
    expect(check.variants!.map((v) => v.id)).toEqual(["cdb", "local"]);
    expect(prepare.variantGroup).toBe(check.variantGroup);
    expect(check.variantToggle).toBe(false);
  });

  it("asks for the PDB only on the local layout's shell variant", () => {
    const local = group(step("docker", "prepare"), "local");
    expect(local.variants[0].inputs!.map((i) => i.id)).toEqual([
      "oracleContainer",
      "dockerPdbName",
    ]);
    expect(local.variants[1].inputs).toBeUndefined();
    expect(group(step("docker", "prepare"), "cdb").variants[0].inputs!.map((i) => i.id)).toEqual([
      "oracleContainer",
    ]);
  });

  it("defaults the self-managed user to a C## common user and managed tabs to a local one", () => {
    expect(step("self-hosted", "prepare").inputs![0]).toMatchObject({
      id: "user",
      default: "C##OTEL",
    });
    expect(step("rds", "prepare").inputs![0]).toMatchObject({ id: "dbUser", default: "OTEL" });
    expect(step("autonomous", "prepare").inputs![0]).toMatchObject({ id: "dbUser" });
  });
});

describe("Oracle card — shells", () => {
  it("runs the grants as SYSDBA inside the container or pod", () => {
    expect(group(step("docker", "prepare"), "cdb").variants[0].code.raw).toMatch(
      /^docker exec -i \{oracleContainer\} sqlplus -s \/ as sysdba <<'SQL'\nCREATE USER/,
    );
    expect(group(step("kubernetes", "prepare"), "cdb").variants[0].code.raw).toContain(
      "kubectl -n {oracleNamespace} exec -i {oraclePod} -- sqlplus -s / as sysdba <<'SQL'",
    );
  });

  it("checks as the monitoring user through the listener, with the password on stdin", () => {
    const self = group(step("self-hosted", "check"), "cdb").variants[0].code.raw;
    expect(self).toContain(
      "sqlplus -s /nolog <<'SQL'\nCONNECT {user}/\"change-me\"@//{host}:{port}/{service}",
    );
    const docker = group(step("docker", "check"), "local").variants[0].code.raw;
    expect(docker).toContain('CONNECT {user}/"change-me"@//localhost:1521/{dockerService}');
    expect(codeOf(step("rds", "check"), "sqlplus")).toContain(
      'CONNECT {dbUser}/"change-me"@//{rdsHost}:{port}/{rdsService}',
    );
  });

  it("logs in to RDS as the master user on stdin", () => {
    expect(codeOf(step("rds", "prepare"), "sqlplus")).toMatch(
      /^sqlplus -s \/nolog <<'SQL'\nCONNECT \{adminUser\}\/"change-me"@\/\/\{rdsHost\}:\{port\}\/\{rdsService\}\nCREATE USER/,
    );
  });

  it("offers only the Database Actions worksheet on Autonomous Database", () => {
    expect(step("autonomous", "prepare").variants!.map((v) => v.id)).toEqual(["sql-client"]);
    expect(codeOf(step("autonomous", "check"), "sql-client")).toBe(oracleAdbCheckSql());
  });

  it("wraps statements in a quoted heredoc", () => {
    expect(sqlplusScript("sqlplus -s /nolog", "SELECT 1 FROM dual;", "CONNECT a/b@//h:1/s")).toBe(
      "sqlplus -s /nolog <<'SQL'\nCONNECT a/b@//h:1/s\nSELECT 1 FROM dual;\nSQL",
    );
  });
});

describe("Oracle card — self-check", () => {
  it("prints the container and one row per view the receiver reads", () => {
    const sql = oracleCheckSql(ORACLE_CDB_VIEWS, true);
    expect(sql).toContain("SYS_CONTEXT('USERENV', 'CON_NAME')");
    expect(sql).toContain("chk('V$CON_SYSSTAT');");
    expect(sql).toContain("chk('CDB_TABLESPACES');");
    expect(sql).toContain("PDBs visible");
    expect(sql.endsWith("END;\n/")).toBe(true);
    expect(oracleCheckSql(ORACLE_LOCAL_VIEWS, false)).not.toContain("PDBs visible");
  });

  it("checks Autonomous grants from ADMIN's side, by view name", () => {
    const sql = oracleAdbCheckSql();
    for (const v of ORACLE_ADB_VIEWS) expect(sql).toContain(`SELECT '${v}' AS name FROM dual`);
    expect(sql).toContain("p.grantee = UPPER('{dbUser}')");
  });
});

describe("Oracle card — collector config", () => {
  const cfg = (tab: OracleHostingId, variant = "linux-amd64") =>
    codeOf(step(tab, "configure"), variant);

  it("connects with endpoint and service, credentials from the environment", () => {
    const yaml = cfg("self-hosted");
    expect(yaml).toContain("endpoint: {host}:{port}");
    expect(yaml).toContain("service: {service}");
    expect(yaml).toContain("username: ${env:ORACLE_USER}");
    expect(cfg("docker", "docker")).toContain("endpoint: {dockerHost}:{port}");
    expect(cfg("docker", "docker")).toContain("service: {dockerService}");
  });

  it("turns SGA on and keeps per-PDB tablespace and session rows apart", () => {
    const yaml = cfg("kubernetes", "kubernetes");
    expect(yaml).toMatch(/oracledb\.sga\.usage:\n\s+enabled: true/);
    expect(yaml).toContain("attributes: [tablespace_name, oracle.db.pdb]");
    expect(yaml).toContain("attributes: [session_type, session_status, oracle.db.pdb]");
  });

  it("stamps the typed host as the instance identity and exports to the org", () => {
    const yaml = cfg("rds");
    expect(yaml).toContain('value: "{rdsHost}"');
    expect(yaml).toContain('value: "{rdsHost}:{port}/{rdsService}"');
    expect(yaml).toContain(`endpoint: ${SUBS.url}/api/${SUBS.org}`);
    expect(yaml).toContain(`Authorization: Basic ${SUBS.token}`);
  });

  it("Autonomous Database: TCPS datasource with the wallet, on 1522", () => {
    const yaml = cfg("autonomous");
    expect(yaml).toContain(
      'datasource: "oracle://${env:ORACLE_USER}:${env:ORACLE_PASSWORD}@{adbHost}:{adbPort}/{adbService}?ssl=true&wallet={adbWallet}"',
    );
    expect(yaml).not.toContain("endpoint: {adbHost}");
    expect(step("autonomous", "configure").inputs!.find((i) => i.id === "adbPort")!.default).toBe(
      "1522",
    );
    expect(step("autonomous", "configure").inputs!.map((i) => i.id)).toEqual([
      "adbHost",
      "adbPort",
      "adbService",
      "adbWallet",
    ]);
  });

  it("puts the RAC hint on the self-hosted configure step", () => {
    expect(step("self-hosted", "configure").note).toBe(gt("dbmSources.oracle.configureRacNote"));
    expect(step("docker", "configure").note).toBeUndefined();
  });
});

describe("Oracle card — run", () => {
  const run = (tab: OracleHostingId, variant: string) => codeOf(step(tab, "run"), variant);

  it("passes the credentials as environment variables", () => {
    expect(run("self-hosted", "linux-amd64")).toBe(
      "ORACLE_USER='{user}' ORACLE_PASSWORD='change-me' otelcol-contrib --config ./config.yaml",
    );
    expect(run("rds", "docker")).toContain(
      "-e ORACLE_USER='{dbUser}' -e ORACLE_PASSWORD='change-me'",
    );
  });

  it("mounts the wallet into the container and the pod on Autonomous Database only", () => {
    expect(run("autonomous", "docker")).toContain('-v "{adbWallet}:{adbWallet}:ro"');
    const k8s = run("autonomous", "kubernetes");
    expect(k8s).toContain("create secret generic {collectorName}-wallet --from-file={adbWallet}");
    expect(k8s).toContain("mountPath: {adbWallet}");
    expect(k8s).toContain("secretName: {collectorName}-wallet");
    expect(run("rds", "docker")).not.toContain("adbWallet");
    expect(run("rds", "kubernetes")).not.toContain("wallet");
  });

  it("reaches a published container port through the gateway alias on the Docker tab", () => {
    expect(run("docker", "docker")).toContain("--add-host=host.docker.internal:host-gateway");
  });
});

describe("Oracle card — verify", () => {
  it("detects the oracledb metrics streams", () => {
    expect(card.detect).toMatchObject({ streamType: "metrics", streamName: "oracledb" });
    expect(card.steps.find((s) => s.id === "verify")!.detectionAnchor).toBe(true);
  });

  it("offers Java and Node.js trace snippets that are not proven by detection", () => {
    const app = card.steps.find((s) => s.id === "app-queries")!;
    expect(app.variants!.map((v) => v.id)).toEqual(["java", "nodejs"]);
    expect(app.notProvenByDetect).toBe(true);
    const node = (app.variants![1] as RichCardStepVariant).code.raw;
    expect(node).toContain('"@opentelemetry/instrumentation-oracledb": { dbStatementDump: true }');
    expect(node).toContain("node --require ./tracing.js app.js");
    expect(node).not.toContain("enhancedDatabaseReporting");
    expect((app.variants![1] as RichCardStepVariant).note).toBe(
      gt("dbmSources.oracle.appQueriesNodeNote"),
    );
    expect((app.variants![0] as RichCardStepVariant).code.raw).toContain(
      `OTEL_EXPORTER_OTLP_ENDPOINT="${SUBS.url}/api/${SUBS.org}"`,
    );
  });
});
