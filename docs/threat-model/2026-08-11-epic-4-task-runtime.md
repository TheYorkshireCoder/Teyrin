# Epic 4 task-runtime threat-model assessment

Every event is tenant/user/workspace scoped. Task IDs and idempotency keys are
path-safe identifiers; terminal tasks reject further events; duplicate keys
return the original result; and the user-facing timeline contains operational
labels only. API tests reject unscoped timeline reads. The local NDJSON store is
a development implementation; production concurrency, retention, and database
isolation remain release gates for the later persistence migration.
