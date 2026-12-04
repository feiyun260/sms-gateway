import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { matchStatuses, requestStatuses, signatureModes } from '../types.ts';
import { oneOf } from './shared.ts';

export const partners = sqliteTable('partners', {
  id: integer().primaryKey({ autoIncrement: true }),
  appId: text('app_id').notNull(),
  appName: text('app_name').notNull(),
  appSecret: text('app_secret').notNull(),
  defaultProvider: text('default_provider').notNull(),
  status: integer().notNull(),
  remark: text(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
}, (table) => [
  uniqueIndex('partners_app_id_key').on(table.appId),
]);

export const partnerIpAllowlist = sqliteTable('partner_ip_allowlist', {
  id: integer().primaryKey({ autoIncrement: true }),
  partnerId: integer('partner_id').notNull().references(() => partners.id, { onDelete: 'cascade' }),
  ipAddress: text('ip_address').notNull(),
  status: integer().notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
}, (table) => [
  uniqueIndex('partner_ip_allowlist_partner_id_ip_address_key').on(table.partnerId, table.ipAddress),
]);

export const templates = sqliteTable('templates', {
  id: integer().primaryKey({ autoIncrement: true }),
  templateCode: text('template_code').notNull(),
  templateName: text('template_name').notNull(),
  contentPattern: text('content_pattern').notNull(),
  signName: text('sign_name').notNull(),
  signatureMode: text('signature_mode', { enum: signatureModes }).notNull(),
  providerName: text('provider_name'),
  providerTemplateId: text('provider_template_id'),
  varsSchema: text('vars_schema', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  status: integer().notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
}, (table) => [
  uniqueIndex('templates_template_code_key').on(table.templateCode),
  check('templates_signature_mode_check', oneOf(table.signatureMode, signatureModes)),
]);

export const messageRequests = sqliteTable('message_requests', {
  id: integer().primaryKey({ autoIncrement: true }),
  requestId: text('request_id').notNull(),
  partnerId: integer('partner_id').notNull().references(() => partners.id, { onDelete: 'restrict' }),
  appId: text('app_id').notNull(),
  templateCode: text('template_code').notNull().references(() => templates.templateCode, { onDelete: 'restrict' }),
  mobile: text().notNull(),
  mobileMasked: text('mobile_masked').notNull(),
  varsJson: text('vars_json', { mode: 'json' }).$type<Record<string, string | number | boolean>>().notNull(),
  renderedContent: text('rendered_content'),
  status: text({ enum: requestStatuses }).notNull(),
  providerName: text('provider_name'),
  providerRequestId: text('provider_request_id'),
  requestHash: text('request_hash'),
  sourceIp: text('source_ip'),
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  acceptedAt: integer('accepted_at', { mode: 'timestamp_ms' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
}, (table) => [
  uniqueIndex('message_requests_request_id_key').on(table.requestId),
  check('message_requests_status_check', oneOf(table.status, requestStatuses)),
  index('message_requests_created_at_idx').on(table.createdAt),
  index('message_requests_app_id_created_at_idx').on(table.appId, table.createdAt),
  index('message_requests_status_created_at_idx').on(table.status, table.createdAt),
  index('message_requests_provider_name_created_at_idx').on(table.providerName, table.createdAt),
  index('message_requests_provider_request_id_idx').on(table.providerRequestId),
  index('message_requests_mobile_created_at_idx').on(table.mobile, table.createdAt),
  index('message_requests_partner_id_idx').on(table.partnerId),
  index('message_requests_template_code_idx').on(table.templateCode),
]);

export const messageAttempts = sqliteTable('message_attempts', {
  id: integer().primaryKey({ autoIncrement: true }),
  requestId: text('request_id').notNull().references(() => messageRequests.requestId, { onDelete: 'cascade' }),
  providerName: text('provider_name').notNull(),
  attemptNo: integer('attempt_no').notNull(),
  submitPayload: text('submit_payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  httpStatus: integer('http_status'),
  providerCode: text('provider_code'),
  providerMessage: text('provider_message'),
  providerRequestId: text('provider_request_id'),
  resultStatus: text('result_status').notNull(),
  startedAt: integer('started_at', { mode: 'timestamp_ms' }).notNull(),
  finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
}, (table) => [
  index('message_attempts_request_id_attempt_no_idx').on(table.requestId, table.attemptNo),
]);

export const providerResponseLogs = sqliteTable('provider_response_logs', {
  id: integer().primaryKey({ autoIncrement: true }),
  requestId: text('request_id').notNull().references(() => messageRequests.requestId, { onDelete: 'cascade' }),
  providerName: text('provider_name').notNull(),
  httpStatus: integer('http_status').notNull(),
  responseBody: text('response_body').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
}, (table) => [
  index('provider_response_logs_request_id_created_at_idx').on(table.requestId, table.createdAt),
]);

export const requestNonces = sqliteTable('request_nonces', {
  id: integer().primaryKey({ autoIncrement: true }),
  appId: text('app_id').notNull(),
  nonce: text().notNull(),
  expiredAt: integer('expired_at', { mode: 'timestamp_ms' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
}, (table) => [
  uniqueIndex('request_nonces_app_id_nonce_key').on(table.appId, table.nonce),
  index('request_nonces_expired_at_idx').on(table.expiredAt),
]);

export const providerPullState = sqliteTable('provider_pull_state', {
  providerName:text('provider_name').primaryKey(), enabled:integer().notNull(), minIntervalMs:integer('min_interval_ms').notNull(),
  lastPulledAt:integer('last_pulled_at',{mode:'timestamp_ms'}), updatedAt:integer('updated_at',{mode:'timestamp_ms'}).notNull(),
});
export const deliveryReportInbox = sqliteTable('delivery_report_inbox', {
  id:integer().primaryKey({autoIncrement:true}), batchId:text('batch_id').notNull(), seqNo:integer('seq_no').notNull(),
  providerName:text('provider_name').notNull(), providerRequestId:text('provider_request_id'), phoneMasked:text('phone_masked').notNull(),
  phoneNormalized:text('phone_normalized'), deliveryStatus:text('delivery_status'), receiveTime:integer('receive_time',{mode:'timestamp_ms'}),
  smsCount:integer('sms_count').notNull(), matchStatus:text('match_status').notNull(), matchedRequestId:text('matched_request_id'),
  rawSummary:text('raw_summary',{mode:'json'}).notNull(), receivedAt:integer('received_at',{mode:'timestamp_ms'}).notNull(),
}, (table) => [
  uniqueIndex('inbox_batch_seq_key').on(table.batchId,table.seqNo),
  index('inbox_match_status_idx').on(table.matchStatus,table.id),
  check('delivery_report_inbox_match_status_check',oneOf(table.matchStatus,matchStatuses)),
]);

export const deliveryReports = sqliteTable('delivery_reports', {
  id: integer().primaryKey({ autoIncrement: true }),
  requestId: text('request_id').notNull().references(() => messageRequests.requestId, { onDelete: 'cascade' }),
  providerName: text('provider_name').notNull(),
  providerRequestId: text('provider_request_id').notNull(),
  phone: text().notNull(),
  deliveryStatus: text('delivery_status').notNull(),
  receiveTime: integer('receive_time', { mode: 'timestamp_ms' }),
  smsCount: integer('sms_count').notNull(),
  diffStatus: text('diff_status', { mode: 'json' }).$type<unknown[]>().notNull(),
  rawPayload: text('raw_payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
}, (table) => [
  uniqueIndex('delivery_reports_provider_name_provider_request_id_key').on(table.providerName, table.providerRequestId),
  index('delivery_reports_request_id_idx').on(table.requestId),
]);
