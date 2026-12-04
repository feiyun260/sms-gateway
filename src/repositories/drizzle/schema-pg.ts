import { sql } from 'drizzle-orm';
import { check, index, integer, jsonb, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core';
import { matchStatuses, requestStatuses, signatureModes } from '../types.ts';
import { oneOf } from './shared.ts';

export const partners = pgTable('partners', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  appId: text('app_id').notNull(),
  appName: text('app_name').notNull(),
  appSecret: text('app_secret').notNull(),
  defaultProvider: text('default_provider').notNull(),
  status: integer().notNull(),
  remark: text(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, (table) => [
  unique('partners_app_id_key').on(table.appId),
]);

export const partnerIpAllowlist = pgTable('partner_ip_allowlist', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  partnerId: integer('partner_id').notNull().references(() => partners.id, { onDelete: 'cascade' }),
  ipAddress: text('ip_address').notNull(),
  status: integer().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, (table) => [
  unique('partner_ip_allowlist_partner_id_ip_address_key').on(table.partnerId, table.ipAddress),
]);

export const templates = pgTable('templates', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  templateCode: text('template_code').notNull(),
  templateName: text('template_name').notNull(),
  contentPattern: text('content_pattern').notNull(),
  signName: text('sign_name').notNull(),
  signatureMode: text('signature_mode', { enum: signatureModes }).notNull(),
  providerName: text('provider_name'),
  providerTemplateId: text('provider_template_id'),
  varsSchema: jsonb('vars_schema').$type<Record<string, unknown>>().notNull(),
  status: integer().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, (table) => [
  unique('templates_template_code_key').on(table.templateCode),
  check('templates_signature_mode_check', oneOf(table.signatureMode, signatureModes)),
]);

export const messageRequests = pgTable('message_requests', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  requestId: text('request_id').notNull(),
  partnerId: integer('partner_id').notNull().references(() => partners.id, { onDelete: 'restrict' }),
  appId: text('app_id').notNull(),
  templateCode: text('template_code').notNull().references(() => templates.templateCode, { onDelete: 'restrict' }),
  mobile: text().notNull(),
  mobileMasked: text('mobile_masked').notNull(),
  varsJson: jsonb('vars_json').$type<Record<string, string | number | boolean>>().notNull(),
  renderedContent: text('rendered_content'),
  status: text({ enum: requestStatuses }).notNull(),
  providerName: text('provider_name'),
  providerRequestId: text('provider_request_id'),
  requestHash: text('request_hash'),
  sourceIp: text('source_ip'),
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, (table) => [
  unique('message_requests_request_id_key').on(table.requestId),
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

export const messageAttempts = pgTable('message_attempts', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  requestId: text('request_id').notNull().references(() => messageRequests.requestId, { onDelete: 'cascade' }),
  providerName: text('provider_name').notNull(),
  attemptNo: integer('attempt_no').notNull(),
  submitPayload: jsonb('submit_payload').$type<Record<string, unknown>>().notNull(),
  httpStatus: integer('http_status'),
  providerCode: text('provider_code'),
  providerMessage: text('provider_message'),
  providerRequestId: text('provider_request_id'),
  resultStatus: text('result_status').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
}, (table) => [
  index('message_attempts_request_id_attempt_no_idx').on(table.requestId, table.attemptNo),
]);

export const providerResponseLogs = pgTable('provider_response_logs', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  requestId: text('request_id').notNull().references(() => messageRequests.requestId, { onDelete: 'cascade' }),
  providerName: text('provider_name').notNull(),
  httpStatus: integer('http_status').notNull(),
  responseBody: text('response_body').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
}, (table) => [
  index('provider_response_logs_request_id_created_at_idx').on(table.requestId, table.createdAt),
]);

export const requestNonces = pgTable('request_nonces', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  appId: text('app_id').notNull(),
  nonce: text().notNull(),
  expiredAt: timestamp('expired_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
}, (table) => [
  unique('request_nonces_app_id_nonce_key').on(table.appId, table.nonce),
  index('request_nonces_expired_at_idx').on(table.expiredAt),
]);

export const providerPullState = pgTable('provider_pull_state', {
  providerName:text('provider_name').primaryKey(), enabled:integer().notNull(), minIntervalMs:integer('min_interval_ms').notNull(),
  lastPulledAt:timestamp('last_pulled_at',{withTimezone:true}), updatedAt:timestamp('updated_at',{withTimezone:true}).notNull(),
});
export const deliveryReportInbox = pgTable('delivery_report_inbox', {
  id:integer().primaryKey().generatedAlwaysAsIdentity(), batchId:text('batch_id').notNull(), seqNo:integer('seq_no').notNull(),
  providerName:text('provider_name').notNull(), providerRequestId:text('provider_request_id'), phoneMasked:text('phone_masked').notNull(),
  phoneNormalized:text('phone_normalized'), deliveryStatus:text('delivery_status'), receiveTime:timestamp('receive_time',{withTimezone:true}),
  smsCount:integer('sms_count').notNull(), matchStatus:text('match_status').notNull(), matchedRequestId:text('matched_request_id'),
  rawSummary:jsonb('raw_summary').notNull(), receivedAt:timestamp('received_at',{withTimezone:true}).notNull(),
}, (table) => [
  unique().on(table.batchId,table.seqNo),
  index('inbox_match_status_idx').on(table.matchStatus,table.id),
  check('delivery_report_inbox_match_status_check',oneOf(table.matchStatus,matchStatuses)),
]);

export const deliveryReports = pgTable('delivery_reports', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  requestId: text('request_id').notNull().references(() => messageRequests.requestId, { onDelete: 'cascade' }),
  providerName: text('provider_name').notNull(),
  providerRequestId: text('provider_request_id').notNull(),
  phone: text().notNull(),
  deliveryStatus: text('delivery_status').notNull(),
  receiveTime: timestamp('receive_time', { withTimezone: true }),
  smsCount: integer('sms_count').notNull(),
  diffStatus: jsonb('diff_status').$type<unknown[]>().notNull(),
  rawPayload: jsonb('raw_payload').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, (table) => [
  unique('delivery_reports_provider_name_provider_request_id_key').on(table.providerName, table.providerRequestId),
  index('delivery_reports_request_id_idx').on(table.requestId),
]);
