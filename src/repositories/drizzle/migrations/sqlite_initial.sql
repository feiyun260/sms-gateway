CREATE TABLE IF NOT EXISTS partners (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id TEXT NOT NULL,
  app_name TEXT NOT NULL,
  app_secret TEXT NOT NULL,
  default_provider TEXT NOT NULL,
  status INTEGER NOT NULL,
  remark TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS partners_app_id_key ON partners (app_id);

CREATE TABLE IF NOT EXISTS partner_ip_allowlist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  partner_id INTEGER NOT NULL REFERENCES partners (id) ON DELETE CASCADE,
  ip_address TEXT NOT NULL,
  status INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS partner_ip_allowlist_partner_id_ip_address_key ON partner_ip_allowlist (partner_id, ip_address);

CREATE TABLE IF NOT EXISTS templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  template_code TEXT NOT NULL,
  template_name TEXT NOT NULL,
  content_pattern TEXT NOT NULL,
  sign_name TEXT NOT NULL,
  signature_mode TEXT NOT NULL,
  provider_name TEXT,
  provider_template_id TEXT,
  vars_schema TEXT NOT NULL,
  status INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CONSTRAINT templates_signature_mode_check CHECK (signature_mode IN ('keep', 'prepend', 'provider'))
);
CREATE UNIQUE INDEX IF NOT EXISTS templates_template_code_key ON templates (template_code);

CREATE TABLE IF NOT EXISTS message_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  partner_id INTEGER NOT NULL REFERENCES partners (id) ON DELETE RESTRICT,
  app_id TEXT NOT NULL,
  template_code TEXT NOT NULL REFERENCES templates (template_code) ON DELETE RESTRICT,
  mobile TEXT NOT NULL,
  mobile_masked TEXT NOT NULL,
  vars_json TEXT NOT NULL,
  rendered_content TEXT,
  status TEXT NOT NULL,
  provider_name TEXT,
  provider_request_id TEXT,
  request_hash TEXT,
  source_ip TEXT,
  error_code TEXT,
  error_message TEXT,
  accepted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CONSTRAINT message_requests_status_check CHECK (status IN ('received', 'accepted', 'submit_failed', 'rejected'))
);
CREATE INDEX IF NOT EXISTS message_requests_created_at_idx ON message_requests (created_at);
CREATE INDEX IF NOT EXISTS message_requests_app_id_created_at_idx ON message_requests (app_id, created_at);
CREATE INDEX IF NOT EXISTS message_requests_status_created_at_idx ON message_requests (status, created_at);
CREATE INDEX IF NOT EXISTS message_requests_provider_name_created_at_idx ON message_requests (provider_name, created_at);
CREATE INDEX IF NOT EXISTS message_requests_provider_request_id_idx ON message_requests (provider_request_id);
CREATE INDEX IF NOT EXISTS message_requests_mobile_created_at_idx ON message_requests (mobile, created_at);
CREATE INDEX IF NOT EXISTS message_requests_partner_id_idx ON message_requests (partner_id);
CREATE INDEX IF NOT EXISTS message_requests_template_code_idx ON message_requests (template_code);
CREATE UNIQUE INDEX IF NOT EXISTS message_requests_request_id_key ON message_requests (request_id);

CREATE TABLE IF NOT EXISTS message_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL REFERENCES message_requests (request_id) ON DELETE CASCADE,
  provider_name TEXT NOT NULL,
  attempt_no INTEGER NOT NULL,
  submit_payload TEXT NOT NULL,
  http_status INTEGER,
  provider_code TEXT,
  provider_message TEXT,
  provider_request_id TEXT,
  result_status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS message_attempts_request_id_attempt_no_idx ON message_attempts (request_id, attempt_no);

CREATE TABLE IF NOT EXISTS provider_response_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL REFERENCES message_requests (request_id) ON DELETE CASCADE,
  provider_name TEXT NOT NULL,
  http_status INTEGER NOT NULL,
  response_body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS provider_response_logs_request_id_created_at_idx ON provider_response_logs (request_id, created_at);

CREATE TABLE IF NOT EXISTS request_nonces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expired_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS request_nonces_expired_at_idx ON request_nonces (expired_at);
CREATE UNIQUE INDEX IF NOT EXISTS request_nonces_app_id_nonce_key ON request_nonces (app_id, nonce);

CREATE TABLE IF NOT EXISTS provider_pull_state (
  provider_name TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK (enabled IN (0,1)), min_interval_ms INTEGER NOT NULL CHECK (min_interval_ms >= 30000), last_pulled_at INTEGER, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS delivery_report_inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT NOT NULL, seq_no INTEGER NOT NULL, provider_name TEXT NOT NULL,
  provider_request_id TEXT, phone_masked TEXT NOT NULL, phone_normalized TEXT, delivery_status TEXT, receive_time INTEGER,
  sms_count INTEGER NOT NULL, match_status TEXT NOT NULL CHECK (match_status IN ('pending','matched','ignored_stale','unmatched','missing_id','invalid_format','conflict','error')),
  matched_request_id TEXT, raw_summary TEXT NOT NULL, received_at INTEGER NOT NULL, UNIQUE(batch_id, seq_no)
);
CREATE INDEX IF NOT EXISTS inbox_match_status_idx ON delivery_report_inbox(match_status,id);
CREATE TABLE IF NOT EXISTS delivery_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL REFERENCES message_requests (request_id) ON DELETE CASCADE,
  provider_name TEXT NOT NULL,
  provider_request_id TEXT NOT NULL,
  phone TEXT NOT NULL,
  delivery_status TEXT NOT NULL,
  receive_time INTEGER,
  sms_count INTEGER NOT NULL,
  diff_status TEXT NOT NULL,
  raw_payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS delivery_reports_request_id_idx ON delivery_reports (request_id);
CREATE UNIQUE INDEX IF NOT EXISTS delivery_reports_provider_name_provider_request_id_key ON delivery_reports (provider_name, provider_request_id);
