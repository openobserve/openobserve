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

import { type CollectorNetwork, collectorRunCommands } from "./dbmCard";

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
