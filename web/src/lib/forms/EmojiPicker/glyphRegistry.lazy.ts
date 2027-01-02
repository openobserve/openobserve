// Copyright 2026 OpenObserve Inc.

// Non-core service glyphs split into a single lazy chunk loaded on first render.

import Postgresql from "~icons/logos/postgresql";
import Mysql from "~icons/logos/mysql-icon";
import MariaDb from "~icons/logos/mariadb-icon";
import Mongodb from "~icons/logos/mongodb-icon";
import Snowflake from "~icons/logos/snowflake-icon";
import Cassandra from "~icons/logos/cassandra";
import DynamoDb from "~icons/logos/aws-dynamodb";
import Aerospike from "~icons/logos/aerospike-icon";
import CouchDb from "~icons/logos/couchdb-icon";
import Sqlite from "~icons/logos/sqlite";
import Sap from "~icons/logos/sap";
import Kafka from "~icons/logos/kafka-icon";
import RabbitMq from "~icons/logos/rabbitmq-icon";
import Nats from "~icons/logos/nats-icon";
import Spark from "~icons/logos/spark";
import Nginx from "~icons/logos/nginx";
import ApacheHttp from "~icons/logos/apache-http";
import Cloudflare from "~icons/logos/cloudflare-icon";
import Kubernetes from "~icons/logos/kubernetes";
import Docker from "~icons/logos/docker-icon";
import Helm from "~icons/logos/helm";
import Argo from "~icons/logos/argo-icon";
import Terraform from "~icons/logos/terraform-icon";
import Ansible from "~icons/logos/ansible";
import Jenkins from "~icons/logos/jenkins";
import GitHubActions from "~icons/logos/github-actions";
import Vercel from "~icons/logos/vercel-icon";
import Heroku from "~icons/logos/heroku-icon";
import Airflow from "~icons/logos/airflow-icon";
import Vault from "~icons/logos/vault-icon";
import Consul from "~icons/logos/consul";
import Linux from "~icons/logos/linux-tux";
import Aws from "~icons/logos/aws";
import Azure from "~icons/logos/microsoft-azure";
import Gcp from "~icons/logos/google-cloud";
import Prometheus from "~icons/logos/prometheus";
import Grafana from "~icons/logos/grafana";
import OpenTelemetry from "~icons/logos/opentelemetry-icon";
import Elasticsearch from "~icons/logos/elasticsearch";
import Logstash from "~icons/logos/logstash";
import Kibana from "~icons/logos/kibana";
import OpenSearch from "~icons/logos/opensearch-icon";
import InfluxDb from "~icons/logos/influxdb-icon";
import VectorDev from "~icons/logos/vector";
import Datadog from "~icons/logos/datadog-icon";
import Sentry from "~icons/logos/sentry-icon";
import Java from "~icons/logos/java";
import Python from "~icons/logos/python";
import Rust from "~icons/logos/rust";
import Go from "~icons/logos/gopher";
import NodeJs from "~icons/logos/nodejs-icon";
import DotNet from "~icons/logos/dotnet";
import FastApi from "~icons/logos/fastapi-icon";
import TypeScript from "~icons/logos/typescript-icon";
import React from "~icons/logos/react";
import VueJs from "~icons/logos/vue";
import GraphQl from "~icons/logos/graphql";
import GitHub from "~icons/logos/github-icon";
import GitLab from "~icons/logos/gitlab-icon";
import Jira from "~icons/logos/jira";
import Slack from "~icons/logos/slack-icon";
import PagerDuty from "~icons/logos/pagerduty-icon";
import Opsgenie from "~icons/logos/opsgenie";
import Okta from "~icons/logos/okta-icon";
import OsQuery from "~icons/logos/osquery";
import GoogleWorkspace from "~icons/logos/google-icon";
import MacOs from "~icons/logos/apple";
import Windows from "~icons/logos/microsoft-windows-icon";
import Curl from "~icons/logos/curl";

export const lazyGlyphs = {
  Postgresql,
  Mysql,
  MariaDb,
  Mongodb,
  Snowflake,
  Cassandra,
  DynamoDb,
  Aerospike,
  CouchDb,
  Sqlite,
  Sap,
  Kafka,
  RabbitMq,
  Nats,
  Spark,
  Nginx,
  ApacheHttp,
  Cloudflare,
  Kubernetes,
  Docker,
  Helm,
  Argo,
  Terraform,
  Ansible,
  Jenkins,
  GitHubActions,
  Vercel,
  Heroku,
  Airflow,
  Vault,
  Consul,
  Linux,
  Aws,
  Azure,
  Gcp,
  Prometheus,
  Grafana,
  OpenTelemetry,
  Elasticsearch,
  Logstash,
  Kibana,
  OpenSearch,
  InfluxDb,
  VectorDev,
  Datadog,
  Sentry,
  Java,
  Python,
  Rust,
  Go,
  NodeJs,
  DotNet,
  FastApi,
  TypeScript,
  React,
  VueJs,
  GraphQl,
  GitHub,
  GitLab,
  Jira,
  Slack,
  PagerDuty,
  Opsgenie,
  Okta,
  OsQuery,
  GoogleWorkspace,
  MacOs,
  Windows,
  Curl,
} as const;

export type LazyGlyphKey = keyof typeof lazyGlyphs;
