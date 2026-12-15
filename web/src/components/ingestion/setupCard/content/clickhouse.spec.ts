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
import clickhouseCard, {
  CLICKHOUSE_CHECK_SQL,
  CLICKHOUSE_CLOUD_API,
  type ClickHouseHostingId,
  clickhouseCollectorConfig,
  clickhouseKeepRegex,
  clickhousePrometheusXml,
} from "./clickhouse";

const SUBS = { url: "https://test.openobserve.ai", org: "test-org", token: "test-ingest-token" };
const card = clickhouseCard(SUBS, gt);

const TABS: ClickHouseHostingId[] = ["self-hosted", "docker", "kubernetes", "cloud"];
const SERVER_TABS: ClickHouseHostingId[] = ["self-hosted", "docker", "kubernetes"];

const visible = (tab: ClickHouseHostingId): RichCardStep[] =>
  card.steps.filter((s) => !s.hostings || s.hostings.includes(tab));
const sid = (tab: ClickHouseHostingId, base: string) =>
  tab === "self-hosted" ? base : `${base}-${tab}`;
const step = (tab: ClickHouseHostingId, base: string) =>
  visible(tab).find((s) => s.id === sid(tab, base))!;
const leaf = (s: RichCardStep, variant?: string) =>
  (variant ? s.variants?.find((x) => x.id === variant) : s.variants?.[0]) as
    RichCardStepVariant | undefined;
const codeOf = (s: RichCardStep, variant?: string) =>
  leaf(s, variant)?.code.raw ?? s.code?.raw ?? "";
const chips = (tab: ClickHouseHostingId) =>
  Object.fromEntries(
    card.hostings!.find((h) => h.id === tab)!.coverage!.map((c) => [c.id, c.state]),
  );

describe("ClickHouse card — registry and tabs", () => {
  it("is registered under the clickHouse slug the Databases route uses", () => {
    expect(hasDataSourceCard("clickHouse")).toBe(true);
    expect(getDataSourceCard("clickHouse", SUBS, gt)!.provider.id).toBe("clickHouse");
  });

  it("offers self-hosted, Docker, Kubernetes and ClickHouse Cloud, each with a description and an icon", () => {
    expect(card.hostings!.map((h) => h.id)).toEqual(TABS);
    for (const h of card.hostings!) {
      expect(h.descriptionKey, h.id).toBeDefined();
      expect(h.placementHintKey, h.id).toBeDefined();
      expect(h.icon, h.id).toBeTruthy();
    }
  });

  it.each(TABS)("%s: enable → check → collector → verify, in that order", (tab) => {
    expect(visible(tab).map((s) => s.id)).toEqual([
      sid(tab, "enable"),
      sid(tab, "check"),
      sid(tab, "install"),
      sid(tab, "configure"),
      sid(tab, "run"),
      sid(tab, "run-service"),
      "verify",
      "app-queries",
    ]);
  });

  it("has no Auto mode: the one-command installer has no ClickHouse recipe", () => {
    expect(card.setupModes).toBeUndefined();
  });

  it("tags every step with a section, prepare first and verify last", () => {
    for (const tab of TABS) {
      const steps = visible(tab);
      expect(steps.every((s) => s.sectionKey)).toBe(true);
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

describe("ClickHouse card — coverage says what the backend actually fills", () => {
  it.each(TABS)("%s: metrics and app traces only", (tab) => {
    expect(chips(tab)).toEqual({
      metrics: "yes",
      "app-queries": "yes",
      "query-log": "no",
      activity: "no",
      "blocked-queries": "no",
      "table-health": "no",
    });
  });

  it("says why query samples are missing", () => {
    const ql = card.hostings![0].coverage!.find((c) => c.id === "query-log")!;
    expect(ql.whyKey).toBe("dbmSources.clickhouse.whyQueryLog");
  });
});

describe("ClickHouse card — the Prometheus endpoint", () => {
  it("turns on every exporter section on the port it is given", () => {
    const xml = clickhousePrometheusXml("9363");
    expect(xml).not.toContain("<errors>");
    for (const tag of ["metrics", "events", "asynchronous_metrics"]) {
      expect(xml).toContain(`<${tag}>true</${tag}>`);
    }
    expect(xml).toContain("<endpoint>/metrics</endpoint>");
    expect(xml).toContain("<port>9363</port>");
  });

  it("self-hosted writes config.d and restarts; Docker mounts the file and publishes 9363", () => {
    const self = codeOf(step("self-hosted", "enable"));
    expect(self).toContain("/etc/clickhouse-server/config.d/prometheus.xml");
    expect(self).toContain("<port>{chPromPort}</port>");
    expect(self).toContain("systemctl restart clickhouse-server");
    const docker = codeOf(step("docker", "enable"));
    expect(docker).toContain("<port>9363</port>");
    expect(docker).toContain("-p {chPromPort}:9363");
    expect(docker).toContain(":/etc/clickhouse-server/config.d/prometheus.xml:ro");
  });

  it("Kubernetes ships a ConfigMap and the StatefulSet/Service excerpt that mounts and exposes it", () => {
    const s = step("kubernetes", "enable");
    expect(codeOf(s, "configmap")).toContain("create configmap clickhouse-prometheus");
    const yaml = codeOf(s, "statefulset");
    expect(yaml).toContain("subPath: prometheus.xml");
    expect(yaml).toContain("containerPort: 9363");
    expect(yaml).toContain("kind: Service");
  });

  it("Cloud changes nothing on the service and warns about idling", () => {
    const s = step("cloud", "enable");
    expect(s.code).toBeUndefined();
    expect(s.variants).toBeUndefined();
    expect(String(s.note)).toContain("does not wake an idle service");
  });

  it("the check proves reachability with curl and reads system.metrics in SQL", () => {
    for (const tab of SERVER_TABS) {
      const s = step(tab, "check");
      expect(codeOf(s, "curl")).toContain("ClickHouseMetrics_Query");
      expect(s.variants!.map((v) => v.id)).toContain("sql-client");
      expect(codeOf(s, "sql-client")).toBe(CLICKHOUSE_CHECK_SQL);
    }
    expect(codeOf(step("cloud", "check"), "curl")).toContain(
      `https://${CLICKHOUSE_CLOUD_API}/v1/organizations/{chCloudOrg}/services/{chCloudService}/prometheus`,
    );
  });

  it("the SQL check uses single quotes only, so it survives the shell's double quotes", () => {
    expect(CLICKHOUSE_CHECK_SQL).not.toContain('"');
  });
});

describe("ClickHouse card — collector config", () => {
  it("scrapes the server tabs' target with the prometheus receiver and names the instance", () => {
    const yaml = clickhouseCollectorConfig({
      identityId: "chHost",
      target: "{chHost}:{chPromPort}",
    });
    expect(yaml).toContain("prometheus/clickhouse:");
    expect(yaml).toContain('- targets: ["{chHost}:{chPromPort}"]');
    // The Databases pages join on service_instance_id, the target's host:port the receiver already sets.
    expect(yaml).not.toContain("resource/identity");
    expect(yaml).not.toContain("basic_auth");
  });

  it("keeps only the curated series, including every one the Databases pages read", () => {
    const yaml = clickhouseCollectorConfig({
      identityId: "chHost",
      target: "{chHost}:{chPromPort}",
    });
    expect(yaml).toContain("action: keep");
    const re = new RegExp(`^${clickhouseKeepRegex()}$`);
    for (const name of [
      "ClickHouseMetrics_Query",
      "ClickHouseMetrics_TCPConnection",
      "ClickHouseMetrics_HTTPConnection",
      "ClickHouseMetrics_MemoryTracking",
      "ClickHouseMetrics_Merge",
      "ClickHouseProfileEvents_Query",
      "ClickHouseProfileEvents_FailedQuery",
      "ClickHouseProfileEvents_InsertedRows",
      "ClickHouseProfileEvents_SelectedRows",
      "ClickHouseProfileEvents_DelayedInserts",
      "ClickHouseProfileEvents_RejectedInserts",
      "ClickHouseProfileEvents_MarkCacheHits",
      "ClickHouseProfileEvents_MarkCacheMisses",
      "ClickHouseAsyncMetrics_Uptime",
      "ClickHouseAsyncMetrics_MaxPartCountForPartition",
      "ClickHouseAsyncMetrics_ReplicasMaxAbsoluteDelay",
    ]) {
      expect(name, name).toMatch(re);
    }
    for (const name of [
      "ClickHouseAsyncMetrics_BlockActiveTime_nbd0",
      "ClickHouseMetrics_QueryThread",
    ]) {
      expect(name, name).not.toMatch(re);
    }
  });

  it("Cloud reads the per-service API with the key as basic auth from env", () => {
    const yaml = clickhouseCollectorConfig({
      identityId: "chCloudHost",
      cloud: { orgId: "chCloudOrg", serviceId: "chCloudService" },
    });
    expect(yaml).toContain("scheme: https");
    expect(yaml).toContain(
      "metrics_path: /v1/organizations/{chCloudOrg}/services/{chCloudService}/prometheus",
    );
    expect(yaml).toContain('filtered_metrics: ["true"]');
    expect(yaml).toContain("honor_labels: true");
    expect(yaml).toContain('value: "{chCloudHost}:443"');
    expect(yaml).toContain("username: ${env:CLICKHOUSE_CLOUD_KEY_ID}");
    expect(yaml).toContain("password: ${env:CLICKHOUSE_CLOUD_KEY_SECRET}");
  });

  it("only Cloud passes credentials to the collector, and no run command keeps an empty env line", () => {
    for (const tab of TABS) {
      const run = step(tab, "run");
      for (const v of run.variants as RichCardStepVariant[]) {
        expect(v.code.raw, `${tab}/${v.id}`).not.toMatch(/^ +\\$/m);
        expect(v.code.raw.includes("CLICKHOUSE_CLOUD_KEY_SECRET"), `${tab}/${v.id}`).toBe(
          tab === "cloud",
        );
      }
    }
    expect(codeOf(step("self-hosted", "run"), "linux-amd64")).toBe(
      "otelcol-contrib --config ./config.yaml",
    );
  });

  it("the Docker tab's collector joins the ClickHouse network", () => {
    const docker = leaf(step("docker", "run"), "docker")!;
    expect(docker.code.raw).toContain("--network {dockerNetwork}");
    expect(docker.inputs!.map((i) => i.id)).toEqual(["dockerNetwork", "collectorName"]);
  });
});

describe("ClickHouse card — verify and app traces", () => {
  it("detects any clickhouse metrics stream", () => {
    expect(card.detect).toMatchObject({ streamType: "metrics", streamName: "clickhouse" });
  });

  it("the app-queries step sends Java spans with the org's endpoint", () => {
    const s = card.steps.find((x) => x.id === "app-queries")!;
    const java = codeOf(s, "java");
    expect(java).toContain("opentelemetry-javaagent.jar");
    expect(java).toContain("https://test.openobserve.ai/api/test-org");
  });
});
