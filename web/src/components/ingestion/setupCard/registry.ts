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

// Registry of in-repo (non-AI) data-source setup cards. A data source opts into
// the rich card by adding a typed builder here, keyed by its route slug. The
// builder receives the per-org {url}/{org}/{token} substitutions and returns a
// RichCardContent (see ./content/sqlServer.ts for the reference card).
//
// AI integrations are NOT registered here — they resolve through their own
// markdown pipeline (ai/content). This registry is only for data sources whose
// content lives inside the openobserve repo.

import type { TranslateFn } from "@/types/i18n";

import type { CardSubstitutions, RichCardContent, SetupCardPresets } from "./types";
import sqlServer from "./content/sqlServer";
import postgres from "./content/postgres";
import mysql from "./content/mysql";
import mariadb from "./content/mariadb";
import mongodb from "./content/mongodb";
import redis from "./content/redis";
import oracle from "./content/oracle";
import clickhouse from "./content/clickhouse";
import documentdb from "./content/documentdb";
import aerospike from "./content/aerospike";
import zookeeper from "./content/zookeeper";
import snowflake from "./content/snowflake";
import cassandra from "./content/cassandra";
import databricks from "./content/databricks";
import dynamodb from "./content/dynamodb";
import kubernetes from "./content/kubernetes";
import linux from "./content/linux";
import windows from "./content/windows";
import macos from "./content/macos";
import gcp from "./content/gcp";
import otlpTraces from "./content/otlpTraces";
import nvidiaDcgm from "./content/nvidiaDcgm";
import snmp from "./content/snmp";
import gnmi from "./content/gnmi";
import redfish from "./content/redfish";
import vmware from "./content/vmware";
import jenkins from "./content/jenkins";
import github from "./content/github";
import gitlab from "./content/gitlab";
import circleci from "./content/circleci";
import buildkite from "./content/buildkite";
import azureDevops from "./content/azureDevops";
import argocd from "./content/argocd";
import argoRollouts from "./content/argoRollouts";
import argoWorkflows from "./content/argoWorkflows";
import fluxcd from "./content/fluxcd";
import tekton from "./content/tekton";
import ansible from "./content/ansible";
import terraform from "./content/terraform";

/**
 * Given per-org substitutions and the caller's `t`, returns a data source's
 * setup-card content. `t` is threaded from the rendering component rather than
 * resolved globally so card copy stays reactive to the component's locale.
 * `presets` is onboarding's tracing answer; a builder with no use for it ignores it.
 */
export type DataSourceCardBuilder = (
  subs: CardSubstitutions,
  t: TranslateFn,
  presets?: SetupCardPresets,
) => RichCardContent;

const registry: Record<string, DataSourceCardBuilder> = {
  sqlServer,
  postgres,
  mySQL: mysql,
  mariaDB: mariadb,
  mongoDB: mongodb,
  redis,
  oracle,
  clickHouse: clickhouse,
  documentDB: documentdb,
  aerospike,
  zookeeper,
  snowflake,
  cassandra,
  databricks,
  dynamoDB: dynamodb,
  kubernetes,
  linux,
  windows,
  macos,
  gcp,
  otlpTraces,
  nvidiaDcgm,
  snmp,
  gnmi,
  redfish,
  vmware,
  jenkins,
  github,
  gitlab,
  circleci,
  buildkite,
  azureDevops,
  argocd,
  argoRollouts,
  argoWorkflows,
  fluxcd,
  tekton,
  ansible,
  terraform,
};

/** Whether a data source slug has an in-repo rich setup card. */
export function hasDataSourceCard(slug: string | undefined): boolean {
  return !!slug && slug in registry;
}

/** Build a data source's rich card content, or undefined if it has none. */
export function getDataSourceCard(
  slug: string | undefined,
  subs: CardSubstitutions,
  t: TranslateFn,
  presets?: SetupCardPresets,
): RichCardContent | undefined {
  if (!slug) return undefined;
  return registry[slug]?.(subs, t, presets);
}
