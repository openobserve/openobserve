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

import type { RichCardStep, RichCardStepVariant } from "../types";
import { getDataSourceCard, hasDataSourceCard } from "../registry";
import { DBM_SECTION_PREPARE, DBM_SECTION_VERIFY } from "./dbmCard";
import documentdbCard, {
  DOCDB_CA_PATH,
  DOCDB_CA_URL,
  DOCDB_CHECK_JS,
  DOCDB_CONNECT,
  DOCDB_INSTANCES,
  DOCDB_PREPARE_JS,
  DOCDB_ROLES,
  type DocumentDbHostingId,
  documentdbCollectorConfig,
} from "./documentdb";

const SUBS = { url: "https://test.openobserve.ai", org: "test-org", token: "test-ingest-token" };
const card = documentdbCard(SUBS, gt);

const TABS: DocumentDbHostingId[] = ["ec2", "docker", "kubernetes"];

const visible = (tab: DocumentDbHostingId): RichCardStep[] =>
  card.steps.filter((s) => !s.hostings || s.hostings.includes(tab));
const sid = (tab: DocumentDbHostingId, base: string) => (tab === "ec2" ? base : `${base}-${tab}`);
const step = (tab: DocumentDbHostingId, base: string) =>
  visible(tab).find((s) => s.id === sid(tab, base) || s.id === base)!;
const leaf = (s: RichCardStep, variant?: string) =>
  (variant ? s.variants?.find((x) => x.id === variant) : s.variants?.[0]) as
    RichCardStepVariant | undefined;
const codeOf = (s: RichCardStep, variant?: string) =>
  leaf(s, variant)?.code.raw ?? s.code?.raw ?? "";

describe("DocumentDB card — registry and tabs", () => {
  it("is registered under the documentDB slug the Databases route uses", () => {
    expect(hasDataSourceCard("documentDB")).toBe(true);
    expect(getDataSourceCard("documentDB", SUBS, gt)!.provider.id).toBe("documentDB");
  });

  it("offers one tab per place the collector runs in the VPC, each with its own machine", () => {
    expect(card.hostings!.map((h) => h.id)).toEqual(TABS);
    const m = Object.fromEntries(card.hostings!.map((h) => [h.id, h.machines]));
    expect(m).toEqual({
      ec2: ["linux-amd64", "linux-arm64"],
      docker: ["docker"],
      kubernetes: ["kubernetes"],
    });
    for (const h of card.hostings!) {
      expect(h.descriptionKey, h.id).toBeDefined();
      expect(h.placementHintKey, h.id).toBeDefined();
    }
  });

  it.each(TABS)("%s: CA → user → check → collector → verify, in that order", (tab) => {
    expect(visible(tab).map((s) => s.id)).toEqual([
      sid(tab, "ca"),
      "prepare",
      "check",
      sid(tab, "install"),
      sid(tab, "configure"),
      sid(tab, "run"),
      ...(tab === "ec2" ? ["run-service"] : []),
      "verify",
      "app-queries",
    ]);
  });

  it("tags every step with a section, prepare first and verify last", () => {
    for (const tab of TABS) {
      const steps = visible(tab);
      expect(steps.every((s) => s.sectionKey)).toBe(true);
      expect(steps[0].sectionKey).toBe(DBM_SECTION_PREPARE);
      expect(steps.at(-1)!.sectionKey).toBe(DBM_SECTION_VERIFY);
    }
  });
});

describe("DocumentDB card — coverage", () => {
  it.each(TABS)("%s: metrics and app traces, no server-side samples", (tab) => {
    const chips = Object.fromEntries(
      card.hostings!.find((h) => h.id === tab)!.coverage!.map((c) => [c.id, c.state]),
    );
    expect(chips).toEqual({
      metrics: "yes",
      "app-queries": "yes",
      "slow-operations": "no",
      activity: "no",
      "blocked-queries": "no",
      "table-health": "no",
    });
  });
});

describe("DocumentDB card — TLS, user and check", () => {
  it("downloads the AWS global bundle; EC2 also installs it where the collector reads it", () => {
    expect(codeOf(step("ec2", "ca"))).toContain(`curl -fsSLO ${DOCDB_CA_URL}`);
    expect(codeOf(step("ec2", "ca"))).toContain(DOCDB_CA_PATH);
    expect(codeOf(step("docker", "ca"))).not.toContain("sudo");
  });

  it("the admin shell uses TLS with the bundle and retryWrites=false", () => {
    expect(DOCDB_CONNECT).toContain("tls=true");
    expect(DOCDB_CONNECT).toContain("tlsCAFile=global-bundle.pem");
    expect(DOCDB_CONNECT).toContain("retryWrites=false");
  });

  it("grants clusterMonitor plus read on admin and local, and checks the same three", () => {
    expect(DOCDB_ROLES).toEqual(["clusterMonitor@admin", "read@admin", "read@local"]);
    expect(DOCDB_PREPARE_JS).toContain('{ role: "clusterMonitor", db: "admin" }');
    expect(DOCDB_PREPARE_JS).toContain('{ role: "read", db: "admin" }');
    expect(DOCDB_PREPARE_JS).toContain('{ role: "read", db: "local" }');
    for (const r of DOCDB_ROLES) expect(DOCDB_CHECK_JS).toContain(`"${r}"`);
  });

  it("the check rejects an Elastic cluster and pings each instance over TLS", () => {
    expect(DOCDB_CHECK_JS).toContain("Elastic clusters are not supported");
    expect(DOCDB_CHECK_JS).toContain("{docdbPrimary}");
    expect(DOCDB_CHECK_JS).toContain("{docdbReplica}");
    expect(DOCDB_CHECK_JS).toContain("tls=true&tlsCAFile=global-bundle.pem");
  });

  it("the scripts fit inside mongosh's single-quoted --eval", () => {
    expect(DOCDB_PREPARE_JS).not.toContain("'");
    expect(DOCDB_CHECK_JS).not.toContain("'");
    expect(
      codeOf(
        card.steps.find((s) => s.id === "prepare")!,
        "mongosh",
      ),
    ).toContain("--quiet --eval '");
  });
});

describe("DocumentDB card — collector config", () => {
  const yaml = documentdbCollectorConfig();

  it("pins one receiver per instance endpoint and never uses the cluster endpoint", () => {
    for (const [name, id] of DOCDB_INSTANCES) {
      expect(yaml).toContain(`mongodb/${name}:`);
      expect(yaml).toContain(`- endpoint: {${id}}:{port}`);
      expect(yaml).toContain(`resource/${name}:`);
      expect(yaml).toContain(`metrics/${name}:`);
    }
    expect(yaml.match(/direct_connection: true/g)).toHaveLength(DOCDB_INSTANCES.length);
    expect(yaml).not.toContain("docdbCluster");
  });

  it("verifies TLS against the AWS bundle and never turns verification off", () => {
    expect(yaml.match(new RegExp(`ca_file: ${DOCDB_CA_PATH}`, "g"))).toHaveLength(
      DOCDB_INSTANCES.length,
    );
    expect(yaml).not.toContain("insecure");
  });

  it("Docker mounts the bundle and Kubernetes ships it in the ConfigMap", () => {
    const docker = codeOf(step("docker", "run"), "docker");
    expect(docker).toContain(`-v "$PWD/global-bundle.pem:${DOCDB_CA_PATH}:ro"`);
    expect(docker).toContain("--network {dockerNetwork}");
    expect(codeOf(step("kubernetes", "run"), "kubernetes")).toContain(
      "--from-file=config.yaml --from-file=global-bundle.pem",
    );
  });

  it("passes the monitoring user's credentials as env vars", () => {
    expect(codeOf(step("ec2", "run"), "linux-amd64")).toContain("DOCDB_USER='{user}'");
    expect(yaml).toContain("username: ${env:DOCDB_USER}");
  });

  it("promises no cache hits, which DocumentDB has no WiredTiger cache to report", () => {
    const verify = card.steps.find((s) => s.id === "verify")!;
    expect(verify.pills!.map(String).join(" ")).not.toMatch(/cache/i);
  });

  it("detects the mongodb metrics streams the receiver writes", () => {
    expect(card.detect).toMatchObject({ streamType: "metrics", streamName: "mongodb" });
  });
});
