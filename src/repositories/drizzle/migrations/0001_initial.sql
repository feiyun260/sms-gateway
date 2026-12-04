SET client_encoding = 'UTF8';

CREATE TABLE IF NOT EXISTS partners (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  app_id text NOT NULL,
  app_name text NOT NULL,
  app_secret text NOT NULL,
  default_provider text NOT NULL,
  status integer NOT NULL,
  remark text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT partners_app_id_key UNIQUE (app_id)
);

CREATE TABLE IF NOT EXISTS partner_ip_allowlist (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  partner_id integer NOT NULL REFERENCES partners (id) ON DELETE CASCADE,
  ip_address text NOT NULL,
  status integer NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT partner_ip_allowlist_partner_id_ip_address_key UNIQUE (partner_id, ip_address)
);

CREATE TABLE IF NOT EXISTS templates (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  template_code text NOT NULL,
  template_name text NOT NULL,
  content_pattern text NOT NULL,
  sign_name text NOT NULL,
  signature_mode text NOT NULL,
  provider_name text,
  provider_template_id text,
  vars_schema jsonb NOT NULL,
  status integer NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT templates_template_code_key UNIQUE (template_code),
  CONSTRAINT templates_signature_mode_check CHECK (signature_mode IN ('keep', 'prepend', 'provider'))
);

CREATE TABLE IF NOT EXISTS message_requests (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id text NOT NULL,
  partner_id integer NOT NULL REFERENCES partners (id) ON DELETE RESTRICT,
  app_id text NOT NULL,
  template_code text NOT NULL REFERENCES templates (template_code) ON DELETE RESTRICT,
  mobile text NOT NULL,
  mobile_masked text NOT NULL,
  vars_json jsonb NOT NULL,
  rendered_content text,
  status text NOT NULL,
  provider_name text,
  provider_request_id text,
  request_hash text,
  source_ip text,
  error_code text,
  error_message text,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT message_requests_request_id_key UNIQUE (request_id),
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

CREATE TABLE IF NOT EXISTS message_attempts (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id text NOT NULL REFERENCES message_requests (request_id) ON DELETE CASCADE,
  provider_name text NOT NULL,
  attempt_no integer NOT NULL,
  submit_payload jsonb NOT NULL,
  http_status integer,
  provider_code text,
  provider_message text,
  provider_request_id text,
  result_status text NOT NULL,
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS message_attempts_request_id_attempt_no_idx ON message_attempts (request_id, attempt_no);

CREATE TABLE IF NOT EXISTS provider_response_logs (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id text NOT NULL REFERENCES message_requests (request_id) ON DELETE CASCADE,
  provider_name text NOT NULL,
  http_status integer NOT NULL,
  response_body text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS provider_response_logs_request_id_created_at_idx ON provider_response_logs (request_id, created_at);

CREATE TABLE IF NOT EXISTS request_nonces (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  app_id text NOT NULL,
  nonce text NOT NULL,
  expired_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  CONSTRAINT request_nonces_app_id_nonce_key UNIQUE (app_id, nonce)
);
CREATE INDEX IF NOT EXISTS request_nonces_expired_at_idx ON request_nonces (expired_at);

CREATE TABLE IF NOT EXISTS provider_pull_state (
  provider_name text PRIMARY KEY, enabled integer NOT NULL CHECK (enabled IN (0,1)), min_interval_ms integer NOT NULL CHECK (min_interval_ms >= 30000), last_pulled_at timestamptz, updated_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS delivery_report_inbox (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, batch_id text NOT NULL, seq_no integer NOT NULL, provider_name text NOT NULL,
  provider_request_id text, phone_masked text NOT NULL, phone_normalized text, delivery_status text, receive_time timestamptz,
  sms_count integer NOT NULL, match_status text NOT NULL CHECK (match_status IN ('pending','matched','ignored_stale','unmatched','missing_id','invalid_format','conflict','error')),
  matched_request_id text, raw_summary jsonb NOT NULL, received_at timestamptz NOT NULL, UNIQUE(batch_id, seq_no)
);
CREATE INDEX IF NOT EXISTS inbox_match_status_idx ON delivery_report_inbox(match_status,id);
CREATE TABLE IF NOT EXISTS delivery_reports (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id text NOT NULL REFERENCES message_requests (request_id) ON DELETE CASCADE,
  provider_name text NOT NULL,
  provider_request_id text NOT NULL,
  phone text NOT NULL,
  delivery_status text NOT NULL,
  receive_time timestamptz,
  sms_count integer NOT NULL,
  diff_status jsonb NOT NULL,
  raw_payload jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT delivery_reports_provider_name_provider_request_id_key UNIQUE (provider_name, provider_request_id)
);
CREATE INDEX IF NOT EXISTS delivery_reports_request_id_idx ON delivery_reports (request_id);
