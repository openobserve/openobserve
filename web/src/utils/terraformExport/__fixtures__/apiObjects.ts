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

/** API objects in the shapes the list and detail endpoints return, one or more per exportable type. */
export const FIXTURES: Record<string, { row: any; detail?: any }[]> = {
  alert: [
    {
      row: {
        alert_id: "2fXkZ8QlmNbYcV1pR3sT",
        name: "High error rate",
        folder_id: "team_alerts",
        alert_type: "scheduled",
      },
      detail: {
        id: "2fXkZ8QlmNbYcV1pR3sT",
        name: "High error rate",
        org_id: "default",
        stream_type: "logs",
        stream_name: "checkout",
        is_real_time: false,
        query_condition: {
          type: "custom",
          conditions: {
            or: [{ column: "status", operator: ">=", value: 500, ignore_case: false }],
          },
          sql: null,
          promql: null,
          aggregation: {
            group_by: ["service"],
            function: "count",
            having: { column: "count", operator: ">", value: 10 },
            multi_alert: true,
          },
          multi_time_range: [{ offSet: "1d" }],
          vrl_function: null,
          search_event_type: null,
        },
        trigger_condition: {
          period: 10,
          operator: ">=",
          threshold: 1,
          frequency: 5,
          cron: "",
          frequency_type: "minutes",
          silence: 30,
          timezone: "UTC",
          tolerance_in_secs: 0,
          align_time: true,
        },
        destinations: ["slack-platform", "oncall-email"],
        template: "slack",
        context_attributes: { team: "payments" },
        row_template: "{service}: {count}",
        description: "5xx responses above the baseline",
        enabled: true,
        tz_offset: 0,
        owner: "owner@example.com",
        last_triggered_at: 1735689600000000,
        updated_at: 1735689600000000,
        priority: 2,
        tags: ["prod", "service:checkout"],
        folder_id: "team_alerts",
        creates_incident: true,
        deduplication: { enabled: true, fingerprint_fields: ["service"], time_window_minutes: 60 },
        pending_period_sec: 120,
        notify_on_recovery: true,
        keep_firing_for: 300,
        runbook_url: "https://runbooks.example.com/errors",
      },
    },
    {
      row: {
        alert_id: "3gYlA9RmnOcZdW2qS4tU",
        name: "Latency p95",
        folder_id: "default",
        alert_type: "realtime",
      },
      detail: {
        id: "3gYlA9RmnOcZdW2qS4tU",
        name: "Latency p95",
        stream_type: "metrics",
        stream_name: "http_request_duration",
        is_real_time: true,
        query_condition: {
          type: "promql",
          promql:
            'histogram_quantile(0.95, rate(http_request_duration_bucket[5m])) > "${threshold}"',
          promql_condition: { column: "value", operator: ">", value: 0.5 },
        },
        trigger_condition: {
          period: 5,
          operator: ">=",
          threshold: 1,
          frequency: 1,
          frequency_type: "minutes",
          silence: 10,
        },
        destinations: [],
        row_template: "",
        description: "",
        enabled: false,
        tz_offset: 0,
        folder_id: "default",
        pending_period_sec: 0,
      },
    },
    {
      row: {
        alert_id: "4hZmB0SnoPdAeX3rT5uV",
        name: "Checkout burn rate",
        folder_id: "default",
        alert_type: "slo",
      },
      detail: {
        id: "4hZmB0SnoPdAeX3rT5uV",
        name: "Checkout burn rate",
        stream_type: "logs",
        stream_name: "checkout",
        is_real_time: false,
        query_condition: {
          type: "slo",
          slo_condition: {
            slo_id: "slo0001",
            kind: "burn_rate",
            operator: ">=",
            critical: 14.4,
            warning: 6,
            long_window_secs: 3600,
            short_window_secs: 300,
          },
        },
        trigger_condition: {
          period: 60,
          operator: ">=",
          threshold: 1,
          frequency: 5,
          frequency_type: "minutes",
          silence: 10,
        },
        destinations: ["slack-platform"],
        enabled: true,
        tz_offset: 0,
        folder_id: "default",
        pending_period_sec: 0,
      },
    },
  ],
  composite_alert: [
    {
      row: {
        alert_id: "c0mp0s1te0001",
        name: "Errors during deploy",
        folder_id: "team_alerts",
        alert_type: "composite",
      },
      detail: {
        id: "c0mp0s1te0001",
        alert_type: "composite",
        folderId: "team_alerts",
        name: "Errors during deploy",
        description: "Both errors and a deploy",
        enabled: true,
        destinations: ["slack-platform"],
        trigger_condition: { silence: 15 },
        creates_incident: false,
        composite_condition: {
          expression: "({2fXkZ8QlmNbYcV1pR3sT} && {3gYlA9RmnOcZdW2qS4tU})",
          warning_counts_as_firing: false,
          stale_child_policy: "treat_as_false",
        },
        children: [],
        pending_period_sec: 60,
      },
    },
  ],
  anomaly_alert: [
    {
      row: {
        anomaly_id: "an0maly0001",
        org_id: "default",
        name: "Checkout volume",
        description: "Order volume drop",
        stream_name: "checkout",
        stream_type: "logs",
        query_mode: "filters",
        filters: [{ field: "level", operator: "=", value: "error" }],
        custom_sql: null,
        detection_function: "count",
        detection_function_field: null,
        histogram_interval: "5m",
        schedule_interval: "5m",
        detection_window_seconds: 3600,
        training_window_days: 28,
        retrain_interval_days: 7,
        alert_budget_per_day: null,
        band_width: 3,
        alert_direction: "below",
        alert_window_buckets: 2,
        alert_window_fire_pct: 100,
        alert_enabled: true,
        alert_destinations: ["slack-platform"],
        enabled: true,
        folder_id: "default",
        owner: "owner@example.com",
        priority: 3,
        tags: ["prod"],
        is_trained: true,
        status: "ready",
      },
    },
  ],
  alert_destination: [
    {
      row: {
        name: "slack-platform",
        url: "https://hooks.slack.com/services/T000/B000/XXXX",
        method: "post",
        skip_tls_verify: false,
        headers: {},
        template: "slack",
        emails: [],
        type: "http",
        metadata: { prebuilt_type: "slack" },
      },
    },
    {
      row: {
        name: "pagerduty-webhook",
        url: "https://events.example.com/v2/enqueue",
        method: "post",
        skip_tls_verify: true,
        headers: { Authorization: "Token abc" },
        template: "pagerduty",
        type: "http",
      },
    },
    {
      row: {
        name: "oncall-email",
        url: "",
        method: "post",
        emails: ["oncall@example.com"],
        template: "email",
        type: "email",
      },
    },
    {
      row: {
        name: "telegram",
        url: "https://api.telegram.org/bot123456:path-token/sendMessage",
        method: "post",
        template: "slack",
        type: "http",
      },
    },
    { row: { name: "jira-app", type: "action", url: "" } },
  ],
  alert_template: [
    {
      row: {
        name: "webhook_with_password",
        body: '{"password": "ab\\"cd\\u003c", "text": "{alert_name}"}',
        type: "http",
        title: "",
      },
    },
    {
      row: {
        name: "pagerduty_events",
        body: '{"routing_key": "literal-routing-key", "event_action": "trigger", "payload": {"summary": "{alert_name}"}}',
        type: "http",
        title: "",
      },
    },
    {
      row: {
        name: "slack",
        body: '{\n  "text": "{alert_name} is firing: {rows}"\n}',
        type: "http",
        title: "",
      },
    },
    {
      row: {
        name: "email",
        body: "<p>{alert_name} fired at {timestamp}</p>",
        type: "email",
        title: "Alert: {alert_name}",
      },
    },
    {
      row: {
        name: "pagerduty",
        body: '{"summary":"{alert_name}"}',
        type: "http",
        isPrebuilt: true,
      },
    },
  ],
  alert_calibration_config: [
    { row: { enabled: true, frequency_minutes: 60, window_minutes: 43200 } },
  ],
  slo: [
    {
      row: {
        id: "slo0001",
        org: "default",
        folder_id: "default",
        name: "Checkout availability",
        description: "",
        sli_type: "count",
        config: {
          source: {
            mode: "single_query",
            query: { stream: "checkout", stream_type: "logs", good_expr: "status < 500" },
          },
        },
        group_by: [],
        window_secs: 2592000,
        slice_interval_secs: 300,
        target: 99.9,
        tags: ["prod"],
        enabled: true,
        owner: "owner@example.com",
      },
    },
    {
      row: {
        id: "slo0002",
        name: "Freshness",
        sli_type: "time_slice",
        config: {
          stream: "ingest",
          stream_type: "logs",
          query_language: "sql",
          query: "SELECT count(*) AS zo_slo_value FROM ingest",
          comparator: ">",
          threshold: 0,
          absent_is_bad: true,
        },
        window_secs: 604800,
        slice_interval_secs: 60,
        target: 99,
        enabled: true,
      },
    },
  ],
  synthetic: [
    {
      // GET /synthetics answers SyntheticListItem: no config, auth or notification settings.
      row: {
        id: "syn0001",
        org_id: "default",
        folder_id: "default",
        name: "Homepage",
        description: "Homepage is up",
        tags: ["prod"],
        type: "http",
        target: "https://example.com",
        frequency: { type: "minutes", interval: 5, cron: "" },
        locations: ["us-east-1"],
        enabled: true,
        created_at: 1767225600000000,
        updated_at: 1767225600000000,
        last_triggered_at: 0,
        status: "passing",
        last_run_class: 0,
        last_run_class_at: 0,
        referenced_by: 0,
      },
      // GET /synthetics/{id} rehydrates config secrets as plaintext on the edit read.
      detail: {
        id: "syn0001",
        org_id: "default",
        folder_id: "default",
        tz_offset: 0,
        name: "Homepage",
        description: "Homepage is up",
        tags: ["prod"],
        type: "http",
        target: "https://example.com",
        config: {
          method: "GET",
          headers: [
            { name: "Accept", value: "application/json" },
            { name: "Authorization", value: "Bearer plain-config-secret" },
          ],
          assertions: [{ type: "status_code", operator: "is", value: 200 }],
        },
        frequency: { type: "minutes", interval: 5, cron: "" },
        locations: ["us-east-1"],
        enabled: true,
        destinations: ["slack-platform"],
        retries: 1,
        wait_before_retry_secs: 5,
        alert_if_fails: 2,
        cooldown_mins: 30,
        collect_rum_data: false,
        session_replay: false,
        auth: { type: "basic", username: "probe", password: "secret" },
        variables: [{ name: "API_KEY", value: "k", secure: true, example: "" }],
      },
    },
  ],
  status_page: [
    {
      row: {
        id: "sp0001",
        name: "Example status",
        slug: "abc",
        visibility: 2,
        password_set: true,
        component_count: 1,
      },
      detail: {
        id: "sp0001",
        name: "Example status",
        slug: "abc",
        description: "Service health",
        visibility: 2,
        password_set: true,
        noindex: true,
        show_uptime_percent: true,
        show_timeline_bars: true,
        show_response_time: true,
        confirm_failures: 3,
        confirm_recovery: 2,
        confirm_after_secs: null,
        brand_name: "Example",
        accent_color: null,
        logo_img: null,
        favicon_img: null,
        components: [{ id: "c1", name: "Website", description: null, check_ids: ["syn0001"] }],
      },
    },
  ],
  downtime: [
    {
      row: {
        id: "dt0001",
        folder_id: "default",
        name: "Weekly maintenance",
        reason: "Database patching",
        condition: { type: "pair", key: "service", operator: "=", value: "checkout" },
        targets: [
          { module: "alerts", folders: { kind: "all" }, tags: [], incident_mode: "muted" },
          {
            module: "slos",
            folders: { kind: "some", folder_ids: ["default"] },
            slo_mode: "exclude",
          },
        ],
        schedule: {
          repeat: "weekly",
          starts_at: 1767225600000000,
          timezone: "Europe/Berlin",
          start_time_local: "22:00",
          duration_secs: 7200,
          weekdays: [6],
        },
        show_banner: false,
        notifications: {
          destinations: ["slack-platform"],
          events: {
            started: true,
            ending_soon: false,
            ended: true,
            cancelled: false,
            extended: false,
          },
          ending_soon_lead_secs: 600,
        },
        status: "scheduled",
      },
    },
  ],
  folder: [
    {
      row: {
        folderId: "default",
        name: "default",
        description: "default",
        folder_type: "dashboards",
      },
    },
    {
      row: {
        folderId: "7123abcdef",
        name: "Platform",
        description: "Platform team",
        folder_type: "dashboards",
        icon: "🚀",
      },
    },
    {
      row: { folderId: "team_alerts", name: "Team alerts", description: "", folder_type: "alerts" },
    },
  ],
  dashboard: [
    {
      row: {
        dashboard_id: "7123dash01",
        title: "Checkout overview",
        folder_id: "7123abcdef",
        version: 8,
      },
      detail: {
        version: 8,
        hash: "123",
        v8: {
          dashboardId: "7123dash01",
          title: "Checkout overview",
          description: "",
          version: 8,
          tabs: [{ tabId: "default", name: "Default", panels: [] }],
          variables: { list: [] },
        },
      },
    },
  ],
  report: [
    {
      row: { report_id: "2bQ7rep0rt", folder_id: "default", name: "weekly-checkout" },
      detail: {
        name: "weekly-checkout",
        title: "Weekly checkout report",
        orgId: "default",
        frequency: { interval: 1, cron: "", type: "weeks", align_time: true },
        start: 1767254400000000,
        dashboards: [
          {
            dashboard: "7123dash01",
            folder: "7123abcdef",
            tabs: ["default"],
            variables: [{ key: "env", value: "prod" }],
            timerange: { type: "relative", period: "1w", from: 0, to: 0 },
            report_type: "pdf",
            email_attachment_type: "standard",
          },
        ],
        destinations: [{ email: "team@example.com" }],
        description: "",
        message: "This week's numbers",
        enabled: true,
        imagePreview: false,
        timezone: "UTC",
        timezoneOffset: 0,
        owner: "owner@example.com",
      },
    },
  ],
  saved_view: [
    {
      row: { org_id: "default", view_id: "sv0001", view_name: "Errors only" },
      detail: {
        org_id: "default",
        view_id: "sv0001",
        view_name: "Errors only",
        data: { query: "level = 'error'", stream: "checkout", for: "last_15m", in: ["a"] },
      },
    },
  ],
  function: [
    {
      row: {
        name: "redact_email",
        function: '.email = redact(.email, filters: ["pattern"])\n.',
        params: "row",
        numArgs: 1,
        transType: 0,
      },
    },
    {
      row: {
        name: "uppercase",
        function: "function(row) { return row; }",
        params: "row",
        transType: 1,
      },
    },
  ],
  pipeline: [
    {
      row: {
        pipeline_id: "pl0001",
        version: 3,
        enabled: true,
        org: "default",
        name: "enrich checkout",
        description: "Enrich and forward",
        source: { source_type: "realtime", stream_name: "checkout", stream_type: "logs" },
        nodes: [
          {
            id: "n1",
            io_type: "input",
            position: { x: 0, y: 0 },
            data: { node_type: "stream", stream_name: "checkout", stream_type: "logs" },
          },
          {
            id: "n2",
            io_type: "default",
            position: { x: 200, y: 0 },
            data: { node_type: "function", name: "redact_email", after_flatten: true },
          },
          {
            id: "n3",
            io_type: "default",
            position: { x: 400, y: 0 },
            data: {
              node_type: "condition",
              version: 2,
              conditions: {
                filterType: "group",
                logicalOperator: "AND",
                conditions: [
                  {
                    filterType: "condition",
                    column: "level",
                    operator: "=",
                    value: "error",
                    logicalOperator: "AND",
                  },
                ],
              },
            },
          },
          {
            id: "n4",
            io_type: "output",
            position: { x: 600, y: 0 },
            data: { node_type: "remote_stream", destination_name: "splunk" },
          },
        ],
        edges: [
          { id: "e1", source: "n1", target: "n2" },
          { id: "e2", source: "n2", target: "n3" },
          { id: "e3", source: "n3", target: "n4" },
        ],
      },
    },
    {
      row: {
        pipeline_id: "pl0002",
        name: "nightly",
        source: { source_type: "scheduled" },
        nodes: [],
        edges: [],
      },
    },
  ],
  pipeline_destination: [
    {
      row: {
        name: "splunk",
        url: "https://splunk.example.com:8088/services/collector",
        method: "post",
        skip_tls_verify: false,
        headers: { Authorization: "Splunk xyz" },
        output_format: { esbulk: { index: "logs" } },
        destination_type_name: "splunk",
        metadata: { region: "eu" },
      },
    },
  ],
  regex_pattern: [
    {
      row: {
        id: "re0001",
        name: "email",
        description: "Email addresses",
        pattern: "[a-z]+@[a-z]+\\.com",
      },
    },
  ],
  oncall_team: [
    {
      row: {
        id: "team0001",
        org_id: "default",
        name: "Payments",
        timezone: "Europe/Berlin",
        description: "Payments on-call",
      },
    },
  ],
  oncall_schedule: [
    {
      row: {
        team_id: "team0001",
        team_name: "Payments",
        schedule: {
          id: "team0001",
          team_id: "team0001",
          timezone: "Europe/Berlin",
          rotations: [
            {
              id: "primary",
              name: "Primary",
              shift_rules: [
                {
                  name: "Base",
                  members: ["a@example.com", "b@example.com"],
                  shift_micros: 604800000000,
                  anchor_micros: 1767600000000000,
                  priority: 0,
                  restrictions: [{ days: [0, 1, 2, 3, 4], start_minute: 540, end_minute: 1080 }],
                },
              ],
            },
          ],
        },
      },
    },
  ],
  oncall_escalation_policy: [
    {
      row: {
        team_id: "team0001",
        team_name: "Payments",
        policy: {
          id: "pol1",
          team_id: "team0001",
          rungs: [
            {
              priority: 1,
              channels: ["email", "webhook"],
              steps: [
                { after_micros: 0, targets: [{ kind: "rotation", rotation_id: "primary" }] },
                {
                  after_micros: 300000000,
                  targets: [{ kind: "whole_team" }, { kind: "user", email: "lead@example.com" }],
                },
              ],
            },
          ],
          destinations: ["slack-platform"],
          l0: {
            mode: { p1: "parallel", p2: "gate", p3: "off", p4: "only" },
            triage_budget_seconds: 120,
            allow_promotion: true,
            max_promotion_steps: 2,
            allow_downgrade: true,
            allow_suppress: false,
          },
        },
      },
    },
  ],
  incident_integration: [
    { row: { id: "default-int", name: "default", source_type: "auto", enabled: true, config: {} } },
    {
      row: {
        id: "int0001",
        org_id: "default",
        name: "Grafana",
        source_type: "grafana",
        token: "o2iat_secret",
        enabled: true,
        config: { severity_field: "level" },
        destinations: ["slack-platform"],
        url: "/api/v2/default/incidents/events/o2iat_secret",
      },
    },
  ],
  role: [
    {
      row: "sre",
      detail: {
        name: "sre",
        permissions: [
          { object: "stream:_all_default", permission: "AllowAll" },
          { object: "dashboard:7123dash01", permission: "AllowGet" },
        ],
        users: ["a@example.com"],
      },
    },
  ],
  group: [
    {
      row: "platform",
      detail: { name: "platform", users: ["a@example.com", "b@example.com"], roles: ["sre"] },
    },
  ],
  org_settings: [
    {
      row: {
        data: {
          scrape_interval: 15,
          trace_id_field_name: "trace_id",
          span_id_field_name: "span_id",
          toggle_ingestion_logs: false,
          enable_streaming_search: true,
          cross_links: [
            {
              name: "Trace",
              url: "https://tracing.example.com/trace/{trace_id}",
              fields: [{ name: "trace_id" }],
            },
          ],
          streaming_aggregation_enabled: true,
          min_auto_refresh_interval: 5,
        },
      },
    },
  ],
  stream: [
    {
      row: {
        name: "checkout",
        storage_type: "s3",
        stream_type: "logs",
        settings: {
          partition_keys: [
            { field: "service", types: "value" },
            { field: "tenant", types: { hash: 16 } },
            { field: "old", disabled: true },
          ],
          full_text_search_keys: ["message"],
          index_fields: ["trace_id"],
          bloom_filter_fields: ["request_id"],
          defined_schema_fields: [],
          distinct_value_fields: [{ name: "service", added_ts: 1 }],
          data_retention: 30,
          flatten_level: 3,
          max_query_range: 0,
          store_original_data: false,
          approx_partition: false,
          index_original_data: false,
          index_all_values: false,
          enable_distinct_fields: true,
          enable_log_patterns_extraction: false,
        },
        schema: [],
      },
    },
  ],
};
