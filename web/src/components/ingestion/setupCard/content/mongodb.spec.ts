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
import mongodbCard, { type MongoHostingId } from "./mongodb";
import {
  MONGO_PREPARE_JS,
  MONGO_SLOW_OPS_STREAM,
  mongoCheckJs,
  mongoCollectorConfig,
  mongoTopologyJs,
  mongoshEval,
} from "./mongoShared";

const SUBS = { url: "https://test.openobserve.ai", org: "test-org", token: "test-ingest-token" };
const card = mongodbCard(SUBS, gt);

const TABS: MongoHostingId[] = ["self-hosted", "docker", "kubernetes", "atlas"];
const LOG_TABS: MongoHostingId[] = ["self-hosted", "docker"];
const AUTO_TABS: MongoHostingId[] = ["self-hosted", "docker"];

const visible = (c: RichCardContent, tab: MongoHostingId): RichCardStep[] =>
  c.steps.filter((s) => !s.hostings || s.hostings.includes(tab));
const ids = (tab: MongoHostingId) => visible(card, tab).map((s) => s.id);
const sid = (tab: MongoHostingId, base: string) =>
  tab === "self-hosted" ? base : `${base}-${tab}`;
const step = (tab: MongoHostingId, base: string) =>
  visible(card, tab).find((s) => s.id === sid(tab, base))!;
const leaf = (s: RichCardStep, variant?: string) =>
  (variant ? s.variants?.find((x) => x.id === variant) : s.variants?.[0]) as
    RichCardStepVariant | undefined;
const codeOf = (s: RichCardStep, variant?: string) =>
  leaf(s, variant)?.code.raw ?? s.code?.raw ?? "";

describe("MongoDB card — hosting tabs", () => {
  it("offers self-hosted, Docker, Kubernetes and Atlas, each with a description and an icon", () => {
    expect(card.hostings!.map((h) => h.id)).toEqual(TABS);
    for (const h of card.hostings!) {
      expect(h.descriptionKey, h.id).toBeDefined();
      expect(h.placementHintKey, h.id).toBeDefined();
      expect(h.icon, h.id).toBeTruthy();
    }
  });

  it.each(TABS)("%s: prepare → collector → verify, in that order", (tab) => {
    const order = [
      sid(tab, "prepare"),
      ...(tab === "atlas" ? [] : [sid(tab, "topology")]),
      ...(tab === "atlas" ? [] : [sid(tab, "slowms")]),
      sid(tab, "check"),
      ...(AUTO_TABS.includes(tab) ? [sid(tab, "quick-install")] : []),
      sid(tab, "install"),
      sid(tab, "configure"),
      sid(tab, "run"),
      sid(tab, "run-service"),
      "verify",
      ...(LOG_TABS.includes(tab) ? ["verify-slow-ops"] : []),
      "app-queries",
    ];
    expect(ids(tab)).toEqual(order);
  });

  it("tags every step with a section, prepare first and verify last", () => {
    for (const tab of TABS) {
      const steps = visible(card, tab);
      expect(
        steps.every((s) => s.sectionKey),
        tab,
      ).toBe(true);
      expect(steps[0].sectionKey).toBe(DBM_SECTION_PREPARE);
      expect(steps.at(-1)!.sectionKey).toBe(DBM_SECTION_VERIFY);
    }
  });

  it("opens the Docker and Kubernetes tabs on their own collector place", () => {
    const tab = (id: string) => card.hostings!.find((h) => h.id === id)!;
    expect(tab("docker").defaultMachine).toBe("docker");
    expect(tab("kubernetes").defaultMachine).toBe("kubernetes");
    expect(tab("self-hosted").machines).not.toContain("kubernetes");
  });
});

describe("MongoDB card — coverage says what the backend actually fills", () => {
  const chips = (tab: MongoHostingId) =>
    Object.fromEntries(
      card.hostings!.find((h) => h.id === tab)!.coverage!.map((c) => [c.id, c.state]),
    );

  it("never promises Activity, Blocked queries or Table health for MongoDB", () => {
    for (const tab of TABS) {
      expect(chips(tab)).toMatchObject({
        activity: "no",
        "blocked-queries": "no",
        "table-health": "no",
      });
    }
  });

  it("offers metrics and app queries everywhere, slow operations only where a log file is readable", () => {
    for (const tab of TABS) {
      expect(Object.keys(chips(tab))).not.toContain("top-queries");
      expect(chips(tab).metrics).toBe("yes");
      expect(chips(tab)["app-queries"]).toBe("yes");
      expect(chips(tab)["slow-operations"]).toBe(LOG_TABS.includes(tab) ? "yes" : "no");
    }
  });
});

describe("MongoDB card — topology", () => {
  it("asks for the topology once, with one Members input per tab", () => {
    const topo = step("self-hosted", "topology");
    expect(topo.sectionKey).toBe(DBM_SECTION_PREPARE);
    expect(topo.variants!.map((v) => v.id)).toEqual(["standalone", "replica-set", "sharded"]);
    expect(topo.inputs!.map((i) => i.id)).toEqual(["members"]);
    expect(step("docker", "topology").inputs!.map((i) => i.id)).toEqual(["dockerMembers"]);
    expect(step("kubernetes", "topology").inputs!.map((i) => i.id)).toEqual(["k8sMembers"]);
  });

  it("prints the member list a replica set or a mongos reports, through the tab's shell", () => {
    const group = step("docker", "topology").variants!.find(
      (v) => v.id === "replica-set",
    ) as RichCardStepVariantGroup;
    expect(group.variants.map((v) => v.id)).toEqual(["docker", "gui"]);
    expect(group.variants[0].code.raw).toContain("docker exec -i {mongoContainer} mongosh");
    expect(mongoTopologyJs("replica-set")).toContain("h.hosts.join");
    expect(mongoTopologyJs("sharded")).toContain('getSiblingDB("config").mongos');
  });

  it("feeds Members into the receiver's hosts and the self-check", () => {
    expect(codeOf(step("self-hosted", "configure"), "linux-amd64")).toContain(
      "- endpoint: {members}",
    );
    expect(mongoCheckJs({ logRows: false, slowmsRow: true, membersId: "members" })).toContain(
      '"{members}".split(",")',
    );
  });
});

describe("MongoDB card — commands", () => {
  it("creates one user with clusterMonitor only and carries its name into later commands", () => {
    expect(MONGO_PREPARE_JS).toContain('roles: [{ role: "clusterMonitor", db: "admin" }]');
    expect(codeOf(step("self-hosted", "prepare"))).toContain('user: "{user}"');
    expect(codeOf(step("self-hosted", "run"), "linux-amd64")).toContain("MONGODB_USER='{user}'");
  });

  it("runs scripts through each tab's own shell", () => {
    expect(codeOf(step("self-hosted", "check"))).toContain("mongosh --host {host} --port {port}");
    expect(codeOf(step("docker", "check"))).toContain("docker exec -i {mongoContainer} mongosh");
    expect(codeOf(step("kubernetes", "check"))).toContain(
      "kubectl -n {mongoNamespace} exec -i {mongoPod}",
    );
    expect(codeOf(step("atlas", "check"))).toContain('mongosh "mongodb+srv://{atlasHost}/admin"');
  });

  it("creates the Atlas user and a read-only API key through the Atlas CLI", () => {
    const prepare = step("atlas", "prepare");
    expect(prepare.variants!.map((v) => v.id)).toEqual(["atlas-cli"]);
    expect(codeOf(prepare)).toContain("--role clusterMonitor@admin");
    expect(codeOf(prepare)).toContain("apiKeys create");
  });

  it("keeps every script single-quote free so the shell's single quotes hold", () => {
    const scripts = [
      MONGO_PREPARE_JS,
      mongoCheckJs({ logRows: true, slowmsRow: true, membersId: "members" }),
      mongoTopologyJs("standalone"),
      mongoTopologyJs("replica-set"),
      mongoTopologyJs("sharded"),
    ];
    for (const js of scripts) expect(js).not.toContain("'");
    expect(mongoshEval("mongosh", "print(1)")).toBe("mongosh --quiet --eval '\nprint(1)\n'");
  });

  it("checks the log destination only where slow operations are tailed, and slowms only off Atlas", () => {
    expect(codeOf(step("self-hosted", "check"))).toContain("getCmdLineOpts");
    expect(codeOf(step("kubernetes", "check"))).not.toContain("getCmdLineOpts");
    expect(codeOf(step("atlas", "check"))).not.toContain("getProfilingStatus");
    expect(codeOf(step("kubernetes", "check"))).toContain("getProfilingStatus");
  });

  it("keeps the profiler off and only lowers the slow threshold", () => {
    expect(codeOf(step("self-hosted", "slowms"))).toContain(
      "setProfilingLevel(0, { slowms: 100 })",
    );
  });

  it("puts the Docker collector on the members' network", () => {
    const docker = leaf(step("docker", "run"), "docker")!;
    expect(docker.code.raw).toContain("--network {dockerNetwork}");
    expect(docker.inputs!.map((i) => i.id)).toEqual(["dockerNetwork", "collectorName"]);
    expect(codeOf(step("self-hosted", "run"), "docker")).not.toContain("{dockerNetwork}");
  });

  it("starts the Docker mongod with a file log on a bind mount and the threshold", () => {
    const code = codeOf(step("docker", "slowms"));
    expect(code).toContain("--name {mongoContainer}");
    expect(code).toContain("--slowms 100");
    expect(code).toContain('-v "$LOG_DIR:/var/log/mongodb"');
    expect(code).toContain("--logpath");
  });

  it("passes the Atlas API key as env vars, not in the file", () => {
    expect(codeOf(step("atlas", "run"), "linux-amd64")).toContain("MONGODB_ATLAS_PRIVATE_KEY=");
    expect(codeOf(step("atlas", "configure"), "linux-amd64")).toContain(
      "${env:MONGODB_ATLAS_PRIVATE_KEY}",
    );
  });
});

describe("MongoDB card — collector config", () => {
  const selfConfig = codeOf(step("self-hosted", "configure"), "linux-amd64");

  it("sends metrics and slow operations to their own streams and nothing to _o2_dbm_server", () => {
    expect(selfConfig).toContain("stream-name: default");
    expect(selfConfig).toContain(`stream-name: ${MONGO_SLOW_OPS_STREAM}`);
    expect(selfConfig).toContain(`endpoint: ${SUBS.url}/api/${SUBS.org}`);
    expect(selfConfig).not.toContain("_o2_dbm_server");
    expect(selfConfig).not.toContain("db.server.top_query");
  });

  it("names the instance after the typed host on every pipeline", () => {
    expect(selfConfig).toContain('key: service.instance.id\n        value: "{host}"');
    expect(selfConfig.match(/resource\/identity/g)!.length).toBeGreaterThanOrEqual(3);
  });

  it("connects to Atlas with mongodb+srv and verified TLS, adds the Atlas API receiver, and tails no log", () => {
    const atlas = mongoCollectorConfig({ hostId: "atlasHost", atlasProjectId: "atlasProject" });
    expect(atlas).toContain("- endpoint: {atlasHost}\n    scheme: mongodb+srv");
    expect(atlas).toContain("insecure: false");
    expect(atlas).toContain("mongodbatlas:\n    public_key: ${env:MONGODB_ATLAS_PUBLIC_KEY}");
    expect(atlas).toContain("receivers: [mongodb, mongodbatlas]");
    expect(atlas).not.toContain("filelog");
  });

  it("tails no log on Kubernetes and Atlas", () => {
    for (const tab of ["kubernetes", "atlas"] as MongoHostingId[]) {
      expect(
        codeOf(step(tab, "configure"), tab === "kubernetes" ? "kubernetes" : "linux-amd64"),
      ).not.toContain("filelog");
    }
  });

  it("gives the Windows collector its own log path", () => {
    const win = leaf(step("self-hosted", "configure"), "windows-amd64")!;
    expect(win.inputs!.map((i) => i.id)).toEqual(["winMongoLogpath"]);
    expect(win.code.raw).toContain("{winMongoLogpath}");
  });
});

describe("MongoDB card — verify", () => {
  const byId = (id: string) => card.steps.find((s) => s.id === id)!;

  it("links metrics, slow operations and app queries to where each lands", () => {
    expect(byId("verify").links!.map((l) => l.to)).toEqual(["/metrics"]);
    expect(byId("verify-slow-ops").links!.map((l) => l.to)).toEqual(["/logs"]);
    expect(byId("app-queries").links!.map((l) => l.to)).toEqual(["/infra/databases", "/traces"]);
  });

  it("instruments apps with the org's traces endpoint and a URL-encoded auth header", () => {
    const app = byId("app-queries");
    expect(app.variants!.map((v) => v.id)).toEqual(["nodejs", "python", "java"]);
    const node = leaf(app, "nodejs")!.code;
    expect(node.raw).toContain(`OTEL_EXPORTER_OTLP_ENDPOINT="${SUBS.url}/api/${SUBS.org}"`);
    expect(node.raw).toContain(`Authorization=Basic%20${SUBS.token}`);
    expect(node.masked).not.toContain(SUBS.token);
  });
});
