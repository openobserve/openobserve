# Database schema (migrations / SeaORM entities)

Applies to every NEW table and column (SQLite and PostgreSQL alike):

- MySQL is not a supported meta store. Support was removed in #10522
  (`src/infra/src/db/mysql.rs` is gone). Do not add MySQL branches, MySQL-only
  migrations, MySQL feature flags or MySQL test matrices. Remaining `mysql`
  mentions in the tree belong to the database monitoring feature, which watches
  customers' MySQL servers, not to the meta store.

- No `json` / `jsonb` columns (sea-orm `.json()` / `.json_binary()`). JSON is
  stored in a `.text()` column holding the serialized string; Rust
  (`serde_json`) parses it. Never push JSON operators or extraction into SQL.
- No `timestamp` / `datetime` / `date` columns (sea-orm `.timestamp()`,
  `.date_time()`, `.date()`). A time field is a Unix timestamp in MICROSECONDS
  stored as `.big_integer()` (Rust `i64`), the same unit `_timestamp` uses
  everywhere else.
- Existing columns that break these rules are legacy; do not add new ones next
  to them, and do not migrate them as part of an unrelated change.
