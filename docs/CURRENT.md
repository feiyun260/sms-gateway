# SMS Gateway 现行规格基线

本文件是仓库唯一现行基线。外部契约、目录职责、存储或通道规划变化时，须与代码在同一次提交更新。

## HTTP 契约

网关提供鉴权发信、查单、回执、风控与轻量管理看板（`/admin` 与 `/api/admin/*`）。

- `POST /api/v1/messages/send`：JSON 对象需提供 `appId`、`timestamp`（整数 Unix **秒**）、`nonce`、`requestId`、`templateCode`、`mobile`、`vars`、`signature`；可选 `provider`。`vars` 是字符串、数字或布尔值的键值对象。通道优先级：请求 → 模板 → 应用 → `SMS_PROVIDER`；未注册的通道不自动降级。
- `GET /api/v1/messages/:requestId`：用 `X-App-Id`、`X-Timestamp`、`X-Nonce`、`X-Signature` 鉴权，只能查询本应用记录并返回最新可用回执。返回 `404` 不区分不存在和归属其他应用。
- `POST /api/v1/webhooks/delivery/:provider` 接受 `application/json` 和 `application/x-www-form-urlencoded`。适配器收到原始正文与解析结果，表单字段以字符串传入。网关按通道和厂商请求号定位原请求，再比对手机号，并返回 `received`、`upserted`、`unmatched`。比对时忽略空白和短横线，大陆手机号的本地格式、`+86` 和 `86` 格式等价，国际号码带 `+` 和纯数字的格式等价。
- 配置 `DELIVERY_WEBHOOK_SECRET` 后，所有回执必须通过令牌校验，缺失或错误时返回 `401 INVALID_WEBHOOK_TOKEN`。生产环境未配置该密钥时，仅配置 `TWILIO_WEBHOOK_URL` 的 Twilio 可依赖 `X-Twilio-Signature` 验签；其他通道回执入口返回 `503 WEBHOOK_AUTH_REQUIRED` 且不写入回执。优先使用 `x-webhook-token` 请求头，未提供请求头时读取 `?token=`。优先使用请求头，查询参数可能进入反向代理访问日志。
- 配置 `TWILIO_WEBHOOK_URL` 后，Twilio 回调还必须通过 `X-Twilio-Signature` 校验。若 Twilio 通过查询参数传送令牌，应将参数包含在 `TWILIO_WEBHOOK_URL` 的完整公开 URL 中，使验签使用与 Twilio 一致的 URL。
- 开发用 `mock` 接受 JSON 数组，每项含 `providerRequestId`、`phone`、`deliveryStatus`（`delivered` / `failed` / `pending`）。可选 `receiveTime`（ISO 8601）、`smsCount`、`diffStatus`。模拟适配器不做厂商验签，生产默认不注册。
- `GET /healthz`：保留 M1 的 `ok`、`status`、`storageDriver`、`defaultProvider`，新增 `providers` 和 `circuitBreakers`，不逐次探测数据库或供应商。
- `GET /openapi.json`：返回 OpenAPI 3.1 文档。
- `GET /admin`、`GET /admin/`：返回零构建单文件自适应管理看板（附 `X-Frame-Options: DENY` 与 `X-Content-Type-Options: nosniff`）。
- `/api/admin/*`：管理看板接口（除 `POST /api/admin/auth/login` 外均须携带有效 `HttpOnly` 签名会话 Cookie，写操作校验同源 `Origin` / `Referer` 防 CSRF，绝不返回 `appSecret` 或明文手机号）：
  - `POST /api/admin/auth/login`、`POST /api/admin/auth/logout`、`GET /api/admin/auth/me`
  - `GET /api/admin/readiness`：读取配置与消费状态，返回 `partnerCount`、`templateCount`、按业务键排序的有效配置 `configSha256`、通道、熔断态及 `pullState`。摘要不含自增 ID 与写入时间，响应不返回配置明文。
  - `POST /api/admin/providers/:name/pull-control`：`{enabled, minIntervalMs?}`，消费权默认关闭；省略间隔时保留原值，首次采用 `DELIVERY_PULL_INTERVAL_MS`（默认 60000，最小 30000）。开关不归零末次拉取时间。
  - `POST /api/admin/providers/:name/pull-reports`：`{limit?}`（1–2000，默认 500）。与自动轮询共用冷却和单飞锁；未启用/进行中为 409，冷却为 429。冷却在出站前提交，拉取失败也不返还。停机最多等待 35 秒；`INCOMPLETE_DRAIN` 表示需要人工核销，勿盲目再次出队。
  - `GET /api/admin/overview?hours=24|168|720`（总览 KPI、按应用汇总、Top 错误、失败模板、各通道健康与熔断快照）
  - `GET /api/admin/messages`、`GET /api/admin/messages/:requestId`（脱敏 `mobileMasked` 审计检索；为防泄露验证码与私密短信正文，详情不返回 `renderedContent` 或正文原文，仅返回 `contentLength` 与模板标识）
  - `GET /api/admin/config`（接入应用与模板只读视图，不含密钥）
  - `POST /api/admin/providers/:name/pause`（人工暂停或恢复指定通道；进程内状态）
  - 登出撤销、登录限流、通道暂停和熔断/限流均为进程内状态；Cookie 使用 `SameSite=Lax`。浏览器写操作校验同源 `Origin` / `Referer` / `Sec-Fetch-Site`；没有浏览器来源头的直连测试客户端按 Cookie 鉴权放行。
  - `POST /api/admin/test-send`（非生产环境管理员在线联调发信，完整走模板渲染、熔断与审计；`NODE_ENV=production` 自动禁用）

### 签名、幂等与状态

`LEGACY_V1_COMPAT_APP_IDS` 是默认空的逗号分隔白名单。标准验签失败且发信体无 `provider` 键时，只有启用且在名单内的应用可用旧原文：`appId=…&mobile=…&nonce=…&templateCode=…&timestamp=…&vars=…`（vars 用紧凑规范 JSON，不 URL 编码；HMAC 小写 hex）。旧协议不签 `requestId`，只应在迁移窗口启用；查单始终要求四个签名头。兼容成功附加 `success/message`、`data.provider/errorMessage`；兼容认证前错误只取决于白名单开关与 `X-Gateway-Protocol: v2`，不取决于应用是否存在。兼容错误码为 `TIMESTAMP_EXPIRED`（400）、`SIGNATURE_INVALID`（401）、`TEMPLATE_VARS_INVALID`（400）。`protocol_usage` 仅记协议和结果，不记录原文。历史 `request_hash IS NULL` 行可查不可重发。

签名为 `HMAC-SHA256(appSecret, UTF-8 签名原文)` 的 64 位十六进制值。发信原文为包含 `appId`、`timestamp`、`nonce`、`requestId`、`templateCode`、`mobile`、`vars` 及可选 `provider` 的紧凑 JSON，不含 `signature`。查单原文为包含 `appId`、`timestamp`、`nonce`、`requestId` 及固定 `operation: "query"` 的紧凑 JSON。JSON 对象的每层键均按字典序排序，字符串按 JSON 转义，数字使用 ECMAScript JSON 表示，不加空白或末尾换行。

应用须启用且匹配已配置的 IP 白名单；允许精确 IP、全匹配 `*` 和 IPv4 整段通配（如 `192.0.2.*`）。`timestamp` 与当前 Unix 秒之差须在 `SIGNATURE_WINDOW_SECONDS` 内（含边界）。网关在 HMAC 验证通过后才原子认领 nonce；发信和查单共用应用级 nonce 空间，每次请求均须使用新 nonce。

`requestId` 在网关全局唯一。通过鉴权并经通道闸门后，同应用用新 nonce 和有效时间戳重发同业务内容，不重复提交。业务哈希为 `appId`、`templateCode`、`mobile`、`vars` 和可选 `provider` 的规范 JSON 的 SHA-256；时间戳、nonce、签名不影响哈希。不同内容或不同应用重复占用单号返回 `409 REQUEST_DUPLICATED`。幂等重放直接返回历史落库结果，不受后续熔断或暂停影响；供应商受理后先将真实终态写入主表，再写次要审计，未知中断状态通过查单与回执收敛，不自动重发。成功或回放成功为 HTTP 200 / `accepted`，处理中回放为 HTTP 202 / `PENDING`，此前失败回放为 HTTP 409 / `PREVIOUS_FAILURE`，不触发再次发送。供应商接收不等于终端送达，终端状态以查单回执为准。

生产环境所有已配置的出站通道端点及 Webhook URL 必须使用 HTTPS；非生产环境允许 HTTP。成功响应包含 `{ ok: true, code, requestId, data }`，错误为 `{ ok: false, code, message, requestId, retryable?, action?, retryAfterSeconds?, data? }`，其中顶层 `requestId` 为 HTTP 追踪 ID（也由 `X-Request-Id` 返回），业务单号在 `data.requestId`。如返回 `Retry-After`，值为整秒。收到 `WAIT_AND_QUERY` 或 `PAUSE_AND_POLL` 时先查单，不要换新单号盲目重发。

### 风控与模板

- 限流和熔断是进程内状态，不跨实例共享。API 入口按 IP 限流，新发信按应用限流；每通道并发已满时直接拒绝，无等待队列。
- 每通道有独立熔断与人工暂停开关。永久错误立即熔断（模板封禁只影响该模板），瞬态及未知厂商结果按窗口累计；窗口长度采用 `CIRCUIT_BREAKER_OPEN_MS`。冷却指数增长，最长一小时，半开只允许一次真实探测，非厂商错误不计数也不会阻塞后续探测。
- `varsSchema` 形如 `{ "code": { "type": "string", "required": true, "maxLength": 6 } }`；类型支持 `string`、`number`、`integer`、`boolean`、`scalar`（字符串/数值/布尔值，按字符串长度应用 maxLength；持久化保留原类型），默认必填。占位符 `{code}`、`{{code}}` 都可用。`keep` 保留渲染正文，`prepend` 加 `【签名】`，`provider` 单独传签名。签名为空时回退 `SMS_DEFAULT_SIGN_NAME`。
- `TRUST_PROXY=true` 仅应在无法直连网关且代理会覆盖外部转发头时开启。生产必须配置 ≥32 字符非占位 `PROXY_SHARED_SECRET`；配置时除 `GET /healthz` 外必须回环 TCP 对端、单一原始 `X-Internal-Proxy-Secret` 头及恒时匹配，否则 403。代理须覆盖外来转发头与密钥头。合法代理才读取 `X-Forwarded-For` 首个有效 IP，关闭时仅使用套接字对端。日志不记录请求正文、签名头或密钥。
- `SIGINT` 和 `SIGTERM` 会停止接收 HTTP 请求、等待已接收请求结束，再关闭存储连接。

## 目录职责

| 路径 | 职责 |
| --- | --- |
| `src/app.ts`、`src/server.ts` | Hono 路由、进程启动及资源生命周期 |
| `src/config/` | Zod 环境变量解析和生产启动护栏 |
| `src/repositories/types.ts` | 领域类型与统一存储契约 |
| `src/repositories/memory/`、`src/repositories/drizzle/` | 内存实现、数据库实现、方言 Schema 与初始迁移 |
| `src/repositories/seed-data.ts` | 仅供开发和测试使用的脱敏示例 |
| `src/routes/`、`src/middlewares/`、`public/admin/` | Hono 路由、请求上下文、IP 限流、错误响应、OpenAPI 及轻量单文件管理看板 |
| `src/services/` | 鉴权、模板、发信编排、回执、风控及管理员会话 |
| `src/providers/` | 通道契约、注册表、环境配置工厂及适配器 |
| `src/utils/` | 共享错误、签名、哈希、脱敏及结构化日志 |
| `scripts/`、`tests/` | 迁移、脱敏检查、冒烟测试、单测与共享存储契约测试 |

后续模块继续遵循入口层 → 业务编排层 → 存储与渠道适配层的单向依赖。厂商协议留在适配器中，不写进业务编排或 HTTP 入口。

## 存储

| `STORAGE_DRIVER` | 行为 |
| --- | --- |
| `memory` | 每实例独立的易失存储，仅用于开发和测试 |
| `sqlite`（默认） | Node 26 `node:sqlite` 通过 Drizzle `sqlite-proxy` 桥接，不依赖原生扩展包。自动创建父目录和初始表；启用 WAL、外键、5 秒锁等待。`:memory:` 用于独立的内存 SQLite |
| `postgres` | `postgres` 客户端与 Drizzle `postgres-js`。启动前先设置 `DATABASE_URL` 并运行 `node scripts/migrate-postgres.ts`，初始迁移可重复执行 |

| 核心表 | 数据及关键约束 |
| --- | --- |
| `partners` | 接入应用；`app_id` 唯一 |
| `partner_ip_allowlist` | 应用的来源 IP；应用和 IP 组合唯一，仓储只返回已启用的 IP |
| `templates` | 模板、变量配置及签名模式；`template_code` 唯一 |
| `message_requests` | 请求状态、错误及厂商关联；`request_id` 唯一，冲突映射为 `DUPLICATE_REQUEST_ID` |
| `message_attempts` | 每次提交尝试、请求载荷及厂商结果 |
| `provider_response_logs` | 与请求关联的厂商响应审计 |
| `request_nonces` | 应用与 nonce 组合唯一；未到期的重复认领被拒绝，到期边界可重新认领 |
| `delivery_report_inbox` | 每个出队项先独立事务入库，业务字段不去重，只唯一 `(batch_id,seq_no)`。原始证据不覆盖，在独立事务按项保存点关联；可重放 pending/unmatched，歧义或矛盾终态 conflict，旧事件 ignored_stale，格式异常、缺号和处理错误分别保留。含规范化手机号，须控制库访问及保留期。 |
| `provider_pull_state` | 消费权、最短间隔、上次预占时间的持久真源；SQLite UTC 毫秒 / PostgreSQL timestamptz。 |
| `delivery_reports` | 以厂商和厂商请求 ID 组合幂等更新；按 `receiveTime ?? updatedAt ?? createdAt` 取最新 |

统计时间范围为左闭右开 `[since, until)`，失败包括 `submit_failed` 和 `rejected`。最近请求支持按应用、状态和厂商过滤；文本检索按请求 ID、手机号和模板编码做区分大小写的字面匹配，手机号专用查询支持全号与尾号。`SEED_DEMO_DATA` 启用时，只在对应表为空时写入示例应用和模板，不覆盖已有配置。

## M3 首批通道

11 个可插拔通道均已实现并接入统一工厂。`mock` 支持离线发送、回调和拉取联调。`aliyun`、`tencent`、`huawei`、`yunpian`、`chuanglan`、`twilio`、`aws-sns`、`vonage` 已按接入时的官方协议实现，`webhook` 按配置对接通用 HTTP 协议。`it1688` 使用 MD5 厂商协议，原样提交已渲染的正文，不二次补签；仅支持国内发送和回执拉取。读超时、损坏响应、无确定拒收的 502、408/504 或成功无回执号均为未知结果，不允许自动重发。10 个非模拟通道均有模拟单测覆盖，真账号实发和真实回执联调待验证。

工厂自动注册配置完整的通道。`SMS_PROVIDER` 所选通道缺配置时启动报错，提示所需变量名。其他通道配置不完整时不注册。生产启动拒绝默认通道的空必填项和常见占位值。

| 通道 | 注册所需环境变量 |
| --- | --- |
| `it1688` | `IT1688_USERNAME`、`IT1688_PASSWORD`；可选 `IT1688_BASE_URL`，生产必须 HTTPS；默认签名不可为占位值或 `YourApp` |
| `aliyun` | `ALIYUN_ACCESS_KEY_ID`、`ALIYUN_ACCESS_KEY_SECRET`、`ALIYUN_SIGN_NAME` |
| `tencent` | `TENCENT_SECRET_ID`、`TENCENT_SECRET_KEY`、`TENCENT_SMS_SDK_APP_ID`、`TENCENT_REGION` |
| `huawei` | `HUAWEI_APP_KEY`、`HUAWEI_APP_SECRET`、`HUAWEI_SENDER`、`HUAWEI_ENDPOINT` |
| `yunpian` | `YUNPIAN_API_KEY` |
| `chuanglan` | `CHUANGLAN_ACCOUNT`、`CHUANGLAN_PASSWORD` |
| `twilio` | `TWILIO_ACCOUNT_SID`、`TWILIO_AUTH_TOKEN`，以及 `TWILIO_FROM` 或 `TWILIO_MESSAGING_SERVICE_SID` |
| `aws-sns` | `AWS_SNS_REGION`、`AWS_SNS_ACCESS_KEY_ID`、`AWS_SNS_SECRET_ACCESS_KEY` |
| `vonage` | `VONAGE_API_KEY`、`VONAGE_API_SECRET`、`VONAGE_FROM` |
| `webhook` | `WEBHOOK_CONFIG_JSON`，至少包含 HTTP(S) `url` 与对象 `bodyTemplate` |

## 环境变量与验证

- `.env.example` 提供完整变量清单与脱敏占位值；运行时解析器以 `src/config/env.ts` 为准。示例文件不会被自动加载，可用 `node --env-file=.env src/server.ts` 显式载入。
- `PROVIDER_TIMEOUT_MS` 是 HTTP 通道请求超时，默认 10000 毫秒。通用 Webhook 的 `WEBHOOK_CONFIG_JSON` 可单独配置 `timeoutMs`，完整配置结构见 `WebhookProviderConfig`。可选端点、签名、回调地址及会话令牌等变量见 `.env.example`。
- `TRUST_PROXY` 默认关闭；它和 `SEED_DEMO_DATA` 接受 `true` / `1` 与 `false` / `0`。不显式设置种子开关时，非生产启用、生产禁用。
- 生产启动禁止 `mock`、`memory`、空值或弱占位管理凭据；管理员密码至少 8 字符、会话密钥至少 24 字符；PostgreSQL 必须提供 `postgres://` 或 `postgresql://` URL。
- `npm run check` 顺序运行强化版开源脱敏扫描（覆盖私钥、GitHub PAT、阿里云/腾讯云/AWS/Twilio 凭据、非占位大陆手机号与公网 IPv4）、TypeScript 检查和 Node 测试。默认验证 Memory、内存 SQLite、临时文件 SQLite 写入并重开、核心发信/风控、11 大通道、管理看板 API 与 `/healthz`。可将 `TEST_DATABASE_URL` 指向**已迁移的空白一次性本地 PostgreSQL 测试库**，让共享套件额外验证 PostgreSQL；该套件会写入测试数据，不得指向业务数据库。
- 容器与 CI：`Dockerfile`（`node:26-alpine`，非 root `node` 用户，仅装生产依赖直跑 `.ts`）、`docker-compose.yml`（默认 SQLite 单容器一键启动）、`docker-compose.postgres.yml`（Gateway + PostgreSQL 16 + 自动迁移组合）与 `.github/workflows/ci.yml`。
- 日常开发基线为 `test`；未经明确授权不合入 `main`、不发布、不推送到公开远程仓库。

## 多实例部署与上游反哺约定

- **单母仓、配置外置**：多套独立部署实例共用本仓 `main`（或发布标签），禁止为单一部署环境长期分叉业务代码仓。域名、密钥、供应商凭据、反向代理配置、数据库文件与私有运维/备份脚本一律放在宿主机独立目录（代码仓外）。
- **禁止宿主机留野代码**：部署机上源码目录保持干净，只读拉取母仓（推荐免密钥 HTTPS）；发现缺陷或新增通用能力（如新通道适配器、风控或看板增强）不得直接在生产源码目录就地修改留存。
- **先反哺母仓、再分批同步**：
  1. 通用修复与新能力回到本仓 `test` 分支开发，补齐单测与本基线文档，通过 `npm run check`（含 0 敏感信息脱敏门禁）及独立审查；
  2. 获授权后快进合入 `main`（按需打语义化标签如 `v1.x.y`）并推送远端；
  3. 各部署实例按「测试实例 → 低峰期正式实例」顺序逐个同步：先执行数据库只读热备 → `git fetch origin && git pull --ff-only origin main` → 依赖有变更时运行 `npm ci --omit=dev` → 优雅重启服务（等待内置排空窗口完成）→ 校验 `GET /healthz` 与 1 笔实测发信/查单。
- **实例专属定制边界**：确属单个环境私有的迁移脚本、告警封装或监控脚本，留在宿主机私有运维目录或内部私有仓库维护，绝不提交到本开源母仓。
