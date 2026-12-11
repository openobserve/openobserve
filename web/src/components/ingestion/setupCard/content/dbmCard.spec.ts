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
import {
  type CollectorNetwork,
  COLLECTOR_NAME_INPUT_ID,
  collectorRunCommands,
  withCollectorNameInput,
} from "./dbmCard";
import mongodbCard from "./mongodb";
import mysqlCard from "./mysql";
import postgresCard from "./postgres";
import sqlServerCard from "./sqlServer";

const run = (network: CollectorNetwork, dockerNetworkInputId?: string) =>
  collectorRunCommands({
    collectorName: "o2-mysql-dbm",
    namespace: "observability",
    env: [["MYSQL_USER", "{user}"]],
    network,
    dockerNetworkInputId,
  });

describe("collectorRunCommands docker", () => {
  it.each([
    ["host", "--network host"],
    ["gateway", "--add-host=host.docker.internal:host-gateway"],
  ] as const)("%s: renders its own flags when no user network is given", (network, flag) => {
    expect(run(network).docker).toContain(` \\\n  ${flag}`);
  });

  it("adds no network flag for 'none'", () => {
    const docker = run("none").docker;
    expect(docker).not.toContain("--network");
    expect(docker).not.toContain("--add-host");
  });

  it.each(["host", "gateway", "none"] as const)(
    "%s: a user-defined network input replaces the network option's flags",
    (network) => {
      const docker = run(network, "dockerNetwork").docker;
      expect(docker).toContain(
        "docker run -d --name o2-mysql-dbm --restart unless-stopped \\\n  --network {dockerNetwork} \\\n",
      );
      expect(docker).not.toContain("--network host");
      expect(docker).not.toContain("--add-host");
    },
  );
});

describe("collectorRunCommands kubernetes", () => {
  it("recreates the Deployment so the closing rollout restart never runs two collectors", () => {
    const k8s = run("none").kubernetes;
    expect(k8s).toContain("kind: Deployment");
    expect(k8s).toContain("spec:\n  replicas: 1\n  strategy:\n    type: Recreate\n  selector:");
    expect(k8s).not.toContain("RollingUpdate");
    expect(k8s).toMatch(/rollout restart deployment\/o2-mysql-dbm$/);
  });

  it("is not affected by the docker network input", () => {
    expect(run("none", "dockerNetwork").kubernetes).toBe(run("none").kubernetes);
  });
});

describe("collector name input", () => {
  const named = collectorRunCommands({
    collectorName: "o2-mysql-dbm",
    namespace: "observability",
    env: [["MYSQL_USER", "{user}"]],
    network: "gateway",
    collectorNameInputId: COLLECTOR_NAME_INPUT_ID,
  });

  it("names the container and every Kubernetes resource from the input", () => {
    expect(named.docker).toContain("docker run -d --name {collectorName} ");
    expect(named.kubernetes).not.toContain("o2-mysql-dbm");
    for (const part of [
      "create secret generic {collectorName}",
      "create configmap {collectorName}",
      "  name: {collectorName}\n",
      "app: {collectorName}",
      "rollout restart deployment/{collectorName}",
    ])
      expect(named.kubernetes).toContain(part);
    expect(named.unix).toBe(run("gateway").unix);
  });

  it("shows the input only on the Docker and Kubernetes variants", () => {
    const variants = [
      { id: "linux-amd64" },
      { id: "docker", inputs: [{ id: "dockerNetwork" }] },
      { id: "kubernetes" },
    ] as RichCardStepVariant[];
    const out = withCollectorNameInput(variants, "o2-x-collector");
    expect(out.map((v) => (v.inputs ?? []).map((i) => i.id))).toEqual([
      [],
      ["dockerNetwork", "collectorName"],
      ["collectorName"],
    ]);
    expect(out[2].inputs![0]).toMatchObject({ default: "o2-x-collector", sanitize: "slug" });
  });

  const SUBS = { url: "https://test.openobserve.ai", org: "test-org", token: "test-token" };
  it.each([
    ["postgres", postgresCard(SUBS, gt), "o2-postgres-collector"],
    ["mysql", mysqlCard(SUBS, gt), "o2-mysql-collector"],
    ["sqlserver", sqlServerCard(SUBS, gt), "o2-sqlserver-collector"],
    ["mongodb", mongodbCard(SUBS, gt), "o2-mongodb-collector"],
  ] as const)(
    "%s: every container run step takes the name, defaulting to today's",
    (_db, card, fixed) => {
      const leaves = (s: RichCardStep) => (s.variants ?? []) as RichCardStepVariant[];
      const runs = card.steps
        .filter((s) => /^run(-|$)/.test(s.id) && !s.id.startsWith("run-service"))
        .flatMap(leaves)
        .filter((v) => v.id === "docker" || v.id === "kubernetes");
      expect(runs.length).toBeGreaterThan(0);
      for (const v of runs) {
        expect(v.code.raw).toContain("{collectorName}");
        expect(v.code.raw).not.toContain(fixed);
        expect(v.inputs!.find((i) => i.id === COLLECTOR_NAME_INPUT_ID)!.default).toBe(fixed);
      }
    },
  );
});
