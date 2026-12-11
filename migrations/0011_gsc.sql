-- Widen the source type constraint without disabling foreign keys or cascading deletes.
-- Every dependent table is copied into a new FK-linked family before any old table is dropped.
-- Apply atomically via D1 migrations; existing source IDs, grants, state and history remain unchanged.
CREATE TABLE data_sources_gsc_new (
  source_id TEXT PRIMARY KEY,
  google_sub TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK(source_type IN ('cws','ga4','gsc','brightdata','public')),
  provider TEXT NOT NULL,
  external_resource_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  auth_status TEXT NOT NULL DEFAULT 'disconnected'
    CHECK(auth_status IN ('disconnected','pending','connected','reauthorization_required')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(google_sub,source_type,external_resource_id)
);
INSERT INTO data_sources_gsc_new SELECT * FROM data_sources;
CREATE TABLE data_source_collectors_gsc_new (
  source_id TEXT NOT NULL REFERENCES data_sources_gsc_new(source_id) ON DELETE CASCADE,
  collector_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(source_id,collector_id)
);
INSERT INTO data_source_collectors_gsc_new SELECT * FROM data_source_collectors;
CREATE TABLE data_source_authorizations_gsc_new (
  source_id TEXT PRIMARY KEY REFERENCES data_sources_gsc_new(source_id) ON DELETE CASCADE,
  google_sub TEXT NOT NULL,
  provider TEXT NOT NULL,
  auth_kind TEXT NOT NULL CHECK(auth_kind IN ('oauth','api-key')),
  provider_account_id TEXT,
  granted_scopes TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK(status IN ('connected','reauthorization_required')),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO data_source_authorizations_gsc_new SELECT * FROM data_source_authorizations;
CREATE TABLE source_oauth_states_gsc_new (
  state TEXT PRIMARY KEY,
  google_sub TEXT NOT NULL,
  source_id TEXT NOT NULL REFERENCES data_sources_gsc_new(source_id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  consumed INTEGER NOT NULL DEFAULT 0 CHECK(consumed IN (0,1))
);
INSERT INTO source_oauth_states_gsc_new SELECT * FROM source_oauth_states;
CREATE TABLE ga4_daily_history_gsc_new (
  source_id TEXT NOT NULL REFERENCES data_sources_gsc_new(source_id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  active_users INTEGER,
  sessions INTEGER,
  page_views INTEGER,
  install_events INTEGER,
  collected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (source_id,date)
);
INSERT INTO ga4_daily_history_gsc_new SELECT * FROM ga4_daily_history;
CREATE TABLE ga4_channel_history_gsc_new (
  source_id TEXT NOT NULL REFERENCES data_sources_gsc_new(source_id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  source_medium TEXT NOT NULL,
  sessions INTEGER NOT NULL,
  active_users INTEGER NOT NULL,
  collected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (source_id,date,source_medium)
);
INSERT INTO ga4_channel_history_gsc_new SELECT * FROM ga4_channel_history;
CREATE TABLE source_collector_runs_gsc_new (
  run_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES data_sources_gsc_new(source_id) ON DELETE CASCADE,
  collector_id TEXT NOT NULL,
  date_from TEXT NOT NULL,
  date_to TEXT NOT NULL,
  trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('manual','scheduled')),
  status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed')),
  rows_written INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at TEXT,
  UNIQUE(source_id,collector_id,date_from,date_to,trigger_kind)
);
INSERT INTO source_collector_runs_gsc_new SELECT * FROM source_collector_runs;

CREATE TABLE _gsc_migration_guard (ok INTEGER NOT NULL CHECK(ok=1));
INSERT INTO _gsc_migration_guard SELECT CASE WHEN (SELECT COUNT(*) FROM data_sources)=(SELECT COUNT(*) FROM data_sources_gsc_new) THEN 1 ELSE 0 END;
INSERT INTO _gsc_migration_guard SELECT CASE WHEN (SELECT COUNT(*) FROM data_source_collectors)=(SELECT COUNT(*) FROM data_source_collectors_gsc_new) THEN 1 ELSE 0 END;
INSERT INTO _gsc_migration_guard SELECT CASE WHEN (SELECT COUNT(*) FROM data_source_authorizations)=(SELECT COUNT(*) FROM data_source_authorizations_gsc_new) THEN 1 ELSE 0 END;
INSERT INTO _gsc_migration_guard SELECT CASE WHEN (SELECT COUNT(*) FROM source_oauth_states)=(SELECT COUNT(*) FROM source_oauth_states_gsc_new) THEN 1 ELSE 0 END;
INSERT INTO _gsc_migration_guard SELECT CASE WHEN (SELECT COUNT(*) FROM ga4_daily_history)=(SELECT COUNT(*) FROM ga4_daily_history_gsc_new) THEN 1 ELSE 0 END;
INSERT INTO _gsc_migration_guard SELECT CASE WHEN (SELECT COUNT(*) FROM ga4_channel_history)=(SELECT COUNT(*) FROM ga4_channel_history_gsc_new) THEN 1 ELSE 0 END;
INSERT INTO _gsc_migration_guard SELECT CASE WHEN (SELECT COUNT(*) FROM source_collector_runs)=(SELECT COUNT(*) FROM source_collector_runs_gsc_new) THEN 1 ELSE 0 END;
DROP TABLE source_collector_runs;
DROP TABLE ga4_channel_history;
DROP TABLE ga4_daily_history;
DROP TABLE source_oauth_states;
DROP TABLE data_source_authorizations;
DROP TABLE data_source_collectors;
DROP TABLE data_sources;
ALTER TABLE data_sources_gsc_new RENAME TO data_sources;
ALTER TABLE data_source_collectors_gsc_new RENAME TO data_source_collectors;
ALTER TABLE data_source_authorizations_gsc_new RENAME TO data_source_authorizations;
ALTER TABLE source_oauth_states_gsc_new RENAME TO source_oauth_states;
ALTER TABLE ga4_daily_history_gsc_new RENAME TO ga4_daily_history;
ALTER TABLE ga4_channel_history_gsc_new RENAME TO ga4_channel_history;
ALTER TABLE source_collector_runs_gsc_new RENAME TO source_collector_runs;
CREATE INDEX IF NOT EXISTS idx_data_sources_owner
  ON data_sources(google_sub,source_type,enabled);
CREATE INDEX IF NOT EXISTS idx_source_oauth_states_expiry ON source_oauth_states(expires_at);
CREATE INDEX IF NOT EXISTS idx_ga4_channel_date ON ga4_channel_history(source_id,date DESC);
DROP TABLE _gsc_migration_guard;

-- Separate Search Console property totals and per-dimension reports. Dates are Pacific.
CREATE TABLE gsc_daily_history (
  source_id TEXT NOT NULL REFERENCES data_sources(source_id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  clicks INTEGER NOT NULL,
  impressions INTEGER NOT NULL,
  ctr REAL NOT NULL,
  position REAL NOT NULL,
  collected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(source_id,date)
);
CREATE TABLE gsc_breakdown_history (
  source_id TEXT NOT NULL REFERENCES data_sources(source_id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  dimension TEXT NOT NULL CHECK(dimension IN ('query','page','country','device')),
  dimension_value TEXT NOT NULL,
  clicks INTEGER NOT NULL,
  impressions INTEGER NOT NULL,
  ctr REAL NOT NULL,
  position REAL NOT NULL,
  collected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(source_id,date,dimension,dimension_value)
);
CREATE INDEX idx_gsc_breakdown_lookup ON gsc_breakdown_history(source_id,dimension,date DESC);
