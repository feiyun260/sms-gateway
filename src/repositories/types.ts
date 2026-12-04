export type Id = number;
export const signatureModes = ['keep', 'prepend', 'provider'] as const;
export const requestStatuses = ['received', 'accepted', 'submit_failed', 'rejected'] as const;
export const failureStatuses = ['submit_failed', 'rejected'] as const satisfies readonly RequestStatus[];
export type SignatureMode = (typeof signatureModes)[number];
export type RequestStatus = (typeof requestStatuses)[number];

interface Entity {
  id: Id;
  createdAt: Date;
}

interface MutableEntity extends Entity {
  updatedAt: Date;
}

export interface Partner extends MutableEntity {
  appId: string;
  appName: string;
  appSecret: string;
  defaultProvider: string;
  status: number;
  remark: string | null;
  allowlistIps: string[];
}

export interface PartnerIpAllowlist extends MutableEntity {
  partnerId: Id;
  ipAddress: string;
  status: number;
}

export interface Template extends MutableEntity {
  templateCode: string;
  templateName: string;
  contentPattern: string;
  signName: string;
  signatureMode: SignatureMode;
  providerName: string | null;
  providerTemplateId: string | null;
  varsSchema: Record<string, unknown>;
  status: number;
}

export interface MessageRequest extends MutableEntity {
  requestId: string;
  partnerId: Id;
  appId: string;
  templateCode: string;
  mobile: string;
  mobileMasked: string;
  varsJson: Record<string, string | number | boolean>;
  renderedContent: string | null;
  status: RequestStatus;
  providerName: string | null;
  providerRequestId: string | null;
  requestHash: string | null;
  sourceIp: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  acceptedAt: Date | null;
}

export interface MessageAttempt extends Entity {
  requestId: string;
  providerName: string;
  attemptNo: number;
  submitPayload: Record<string, unknown>;
  httpStatus: number | null;
  providerCode: string | null;
  providerMessage: string | null;
  providerRequestId: string | null;
  resultStatus: string;
  startedAt: Date;
  finishedAt: Date | null;
}

export interface ProviderResponseLog extends Entity {
  requestId: string;
  providerName: string;
  httpStatus: number;
  responseBody: string;
}

export interface RequestNonce extends Entity {
  appId: string;
  nonce: string;
  expiredAt: Date;
}

export interface DeliveryReport extends MutableEntity {
  requestId: string;
  providerName: string;
  providerRequestId: string;
  phone: string;
  deliveryStatus: string;
  receiveTime: Date | null;
  smsCount: number;
  diffStatus: unknown[];
  rawPayload: Record<string, unknown>;
}

type GeneratedFields = 'id' | 'createdAt' | 'updatedAt';
export type CreateInput<T extends Entity> = Omit<T, GeneratedFields>
  & Partial<Pick<T, Extract<keyof T, 'createdAt' | 'updatedAt'>>>;

export type CreatePartnerInput = Omit<CreateInput<Partner>, 'allowlistIps'> & {
  allowlistIps?: string[];
};

export type RequestChanges = Partial<Omit<MessageRequest, 'id' | 'requestId' | 'createdAt'>>;

export interface TimeRange {
  since: Date;
  until: Date;
}

export interface RecentFailuresQuery {
  limit: number;
  appId?: string;
}

export interface RecentRequestsQuery extends RecentFailuresQuery {
  status?: RequestStatus;
  providerName?: string;
  query?: string;
}

export interface AppSummary {
  appId: string;
  accepted: number;
  submitFailed: number;
  rejected: number;
  received: number;
  total: number;
  lastSeen: Date;
}

export interface StatusSummary {
  status: RequestStatus;
  total: number;
}

export interface ErrorSummary {
  errorCode: string;
  total: number;
}

export interface AppErrorSummary extends ErrorSummary {
  appId: string;
}

export interface FailedTemplateSummary {
  appId: string;
  templateCode: string;
  total: number;
}

export interface PartnerRepository {
  listAll(): Promise<Partner[]>;
  findByAppId(appId: string): Promise<Partner | undefined>;
  create(input: CreatePartnerInput): Promise<Partner>;
}

export interface TemplateRepository {
  listAll(): Promise<Template[]>;
  findByCode(templateCode: string): Promise<Template | undefined>;
  create(input: CreateInput<Template>): Promise<Template>;
}

export interface RequestRepository {
  create(input: CreateInput<MessageRequest>): Promise<MessageRequest>;
  update(requestId: string, changes: RequestChanges): Promise<MessageRequest | undefined>;
  findByRequestId(requestId: string): Promise<MessageRequest | undefined>;
  findByProviderRequestId(providerRequestId: string, providerName?: string): Promise<MessageRequest | undefined>;
  findMessagesByMobile(query: { mobile: string; limit: number }): Promise<MessageRequest[]>;
  findRecentFailures(query: RecentFailuresQuery): Promise<MessageRequest[]>;
  listRecent(query: RecentRequestsQuery): Promise<MessageRequest[]>;
  summarizeByApp(range: TimeRange): Promise<AppSummary[]>;
  summarizeByStatus(range: TimeRange): Promise<StatusSummary[]>;
  summarizeErrorCodes(range: Omit<TimeRange, 'until'> & {
    until?: Date;
    limit: number;
  }): Promise<ErrorSummary[]>;
  summarizeErrorsByApp(range: TimeRange & { limit: number }): Promise<AppErrorSummary[]>;
  summarizeFailedTemplatesByApp(range: TimeRange & { limit: number }): Promise<FailedTemplateSummary[]>;
}

export interface AttemptRepository {
  create(input: CreateInput<MessageAttempt>): Promise<MessageAttempt>;
  findByRequestId(requestId: string): Promise<MessageAttempt[]>;
}

export interface ProviderResponseLogRepository {
  create(input: CreateInput<ProviderResponseLog>): Promise<ProviderResponseLog>;
  findByRequestId(requestId: string): Promise<ProviderResponseLog[]>;
}

export interface DeliveryReportRepository {
  upsert(input: CreateInput<DeliveryReport>): Promise<DeliveryReport>;
  findLatestByRequestId(requestId: string): Promise<DeliveryReport | undefined>;
  findByProviderRequestId(providerName: string, providerRequestId: string): Promise<DeliveryReport | undefined>;
}

export interface NonceRepository {
  claim(appId: string, nonce: string, expiredAt: Date, now?: Date): Promise<boolean>;
}

export const matchStatuses = ['pending','matched','ignored_stale','unmatched','missing_id','invalid_format','conflict','error'] as const;
export type MatchStatus = typeof matchStatuses[number];
export interface InboxInput {
  providerRequestId:string|null; phoneMasked:string; phoneNormalized:string|null; deliveryStatus:'pending'|'delivered'|'failed'|null;
  receiveTime:Date|null; smsCount:number; rawSummary:Record<string,unknown>; matchStatus:'pending'|'missing_id'|'invalid_format';
}
export interface InboxRepository {
  persistInboxBatch(batchId:string,providerName:string,items:InboxInput[],receivedAt:Date):Promise<void>;
  reconcileInboxItems(batchId?:string):Promise<MatchStatus[]>;
}
export interface PullState {providerName:string; enabled:boolean; minIntervalMs:number; lastPulledAt:Date|null; updatedAt:Date}
export interface PullStateRepository {
  list():Promise<PullState[]>;
  control(name:string, enabled:boolean, minIntervalMs:number|undefined, now:Date, defaultInterval?:number):Promise<PullState>;
  reserve(name:string,now:Date):Promise<'disabled'|'claimed'|'cooldown'>;
}
export interface GatewayRepositories {
  inboxRepository:InboxRepository;
  pullStateRepository:PullStateRepository;
  partnerRepository: PartnerRepository;
  templateRepository: TemplateRepository;
  requestRepository: RequestRepository;
  attemptRepository: AttemptRepository;
  providerResponseLogRepository: ProviderResponseLogRepository;
  deliveryReportRepository: DeliveryReportRepository;
  nonceRepository: NonceRepository;
}

export interface RepositoryConnection {
  repositories: GatewayRepositories;
  close(): Promise<void>;
}
