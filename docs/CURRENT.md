# SMS Gateway 现行规格基线

本文件是仓库唯一现行基线。外部契约、目录职责、存储或通道规划变化时，须与代码在同一次提交更新。

## M2 HTTP 契约

M2 在 Node.js 26、Hono、Zod v4 和 Drizzle 存储底座上提供鉴权发信、查单、回执和风控。仅注册模拟通道，不发送真实短信；暂无管理 HTTP 路由。

- `POST /api/v1/messages/send`：JSON 对象需提供 `appId`、`timestamp`（整数 Unix **秒**）、`nonce`、`requestId`、`templateCode`、`mobile`、`vars`、`signature`；可选 `provider`。`vars` 是字符串、数字或布尔值的键值对象。通道优先级：请求 → 模板 → 应用 → `SMS_PROVIDER`；未注册的通道不自动降级。
- `GET /api/v1/messages/:requestId`：用 `X-App-Id`、`X-Timestamp`、`X-Nonce`、`X-Signature` 鉴权，只能查询本应用记录并返回最新可用回执。返回 `404` 不区分不存在和归属其他应用。
- `POST /api/v1/webhooks/delivery/:provider`：由适配器验证并解释回调，按通道及厂商请求号匹配，并返回 `received`、`upserted`、`unmatched` 计数。开发用 `mock` 接受 JSON 数组，每项含 `providerRequestId`、`phone`、`deliveryStatus`（`delivered` / `failed` / `pending`）；可选 `receiveTime`（ISO 8601）、`smsCount`、`diffStatus`。模拟回调不验签，不可用作真实回执来源；生产不注册 mock。
- `GET /healthz`：保留 M1 的 `ok`、`status`、`storageDriver`、`defaultProvider`，新增 `providers` 和 `circuitBreakers`，不逐次探测数据库或供应商。
- `GET /openapi.json`：返回 OpenAPI 3.1 文档。

### 签名、幂等与状态

签名为 `HMAC-SHA256(appSecret, UTF-8 签名原文)` 的 64 位十六进制值。发信原文为包含 `appId`、`timestamp`、`nonce`、`requestId`、`templateCode`、`mobile`、`vars` 及可选 `provider` 的紧凑 JSON，不含 `signature`。查单原文为包含 `appId`、`timestamp`、`nonce`、`requestId` 及固定 `operation: "query"` 的紧凑 JSON。JSON 对象的每层键均按字典序排序，字符串按 JSON 转义，数字使用 ECMAScript JSON 表示，不加空白或末尾换行。

应用须启用且匹配已配置的 IP 白名单；允许精确 IP、全匹配 `*` 和 IPv4 整段通配（如 `192.0.2.*`）。`timestamp` 与当前 Unix 秒之差须在 `SIGNATURE_WINDOW_SECONDS` 内（含边界）。网关在 HMAC 验证通过后才原子认领 nonce；发信和查单共用应用级 nonce 空间，每次请求均须使用新 nonce。

`requestId` 在网关全局唯一。通过鉴权并经通道闸门后，同应用用新 nonce 和有效时间戳重发同业务内容，不重复提交。业务哈希为 `appId`、`templateCode`、`mobile`、`vars` 和可选 `provider` 的规范 JSON 的 SHA-256；时间戳、nonce、签名不影响哈希。不同内容或不同应用重复占用单号返回 `409 REQUEST_DUPLICATED`。成功或回放成功为 HTTP 200 / `accepted`，处理中回放为 HTTP 202 / `PENDING`，此前失败回放为 HTTP 409 / `PREVIOUS_FAILURE`，不触发再次发送。供应商接收不等于终端送达，终端状态以查单回执为准。

成功响应包含 `{ ok: true, code, requestId, data }`，错误为 `{ ok: false, code, message, requestId, retryable?, action?, retryAfterSeconds?, data? }`，其中顶层 `requestId` 为 HTTP 追踪 ID（也由 `X-Request-Id` 返回），业务单号在 `data.requestId`。如返回 `Retry-After`，值为整秒。收到 `WAIT_AND_QUERY` 或 `PAUSE_AND_POLL` 时先查单，不要换新单号盲目重发。

### 风控与模板

- 限流和熔断是进程内状态，不跨实例共享。API 入口按 IP 限流，新发信按应用限流；每通道并发已满时直接拒绝，无等待队列。
- 每通道有独立熔断与人工暂停开关。永久错误立即熔断（模板封禁只影响该模板），瞬态及未知厂商结果按窗口累计；窗口长度采用 `CIRCUIT_BREAKER_OPEN_MS`。冷却指数增长，最长一小时，半开只允许一次真实探测，非厂商错误不计数也不会阻塞后续探测。
- `varsSchema` 形如 `{ "code": { "type": "string", "required": true, "maxLength": 6 } }`；类型支持 `string`、`number`、`integer`、`boolean`，默认必填。占位符 `{code}`、`{{code}}` 都可用。`keep` 保留渲染正文，`prepend` 加 `【签名】`，`provider` 单独传签名。签名为空时回退 `SMS_DEFAULT_SIGN_NAME`。
- `TRUST_PROXY=true` 仅应在无法直连网关且代理会覆盖外部转发头时开启。开启后读取 `X-Forwarded-For` 首个有效 IP，关闭时仅使用套接字对端。日志不记录请求正文、签名头或密钥。
- `SIGINT` 和 `SIGTERM` 会停止接收 HTTP 请求、等待已接收请求结束，再关闭存储连接。

## 目录职责

| 路径 | 职责 |
| --- | --- |
| `src/app.ts`、`src/server.ts` | Hono 路由、进程启动及资源生命周期 |
| `src/config/` | Zod 环境变量解析和生产启动护栏 |
| `src/repositories/types.ts` | 领域类型与统一存储契约 |
| `src/repositories/memory/`、`src/repositories/drizzle/` | 内存实现、数据库实现、方言 Schema 与初始迁移 |
| `src/repositories/seed-data.ts` | 仅供开发和测试使用的脱敏示例 |
| `src/routes/`、`src/middlewares/` | Hono 路由、请求上下文、IP 限流、错误响应及 OpenAPI |
| `src/services/` | 鉴权、模板、发信编排、回执、风控及管理员会话 |
| `src/providers/` | 通道契约、注册表及模拟适配器 |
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
| `delivery_reports` | 以厂商和厂商请求 ID 组合幂等更新；按 `receiveTime ?? updatedAt ?? createdAt` 取最新 |

统计时间范围为左闭右开 `[since, until)`，失败包括 `submit_failed` 和 `rejected`。最近请求支持按应用、状态和厂商过滤；文本检索按请求 ID、手机号和模板编码做区分大小写的字面匹配，手机号专用查询支持全号与尾号。`SEED_DEMO_DATA` 启用时，只在对应表为空时写入示例应用和模板，不覆盖已有配置。

## 首批通道

- `mock`：M2 已实现本地模拟发送、回调和拉取。后续通道尚未实现。
- `webhook`：通用 HTTP 通道。
- `aliyun`、`tencent`、`huawei`：阿里云、腾讯云、华为云。
- `yunpian`、`chuanglan`：云片、创蓝。
- `twilio`、`aws-sns`、`vonage`：国际通道。

## 环境变量与验证

- `.env.example` 提供完整变量清单与脱敏占位值；运行时解析器以 `src/config/env.ts` 为准。示例文件不会被自动加载，可用 `node --env-file=.env src/server.ts` 显式载入。
- `TRUST_PROXY` 默认关闭；它和 `SEED_DEMO_DATA` 接受 `true` / `1` 与 `false` / `0`。不显式设置种子开关时，非生产启用、生产禁用。
- 生产启动禁止 `mock`、`memory`、空值或弱占位管理凭据；管理员密码至少 8 字符、会话密钥至少 24 字符；PostgreSQL 必须提供 `postgres://` 或 `postgresql://` URL。
- `npm run check` 顺序运行开源脱敏扫描、TypeScript 检查和 Node 测试。默认验证 Memory、内存 SQLite、临时文件 SQLite 写入并重开以及 `/healthz`。可将 `TEST_DATABASE_URL` 指向**已迁移的空白一次性本地 PostgreSQL 测试库**，让共享套件额外验证 PostgreSQL；该套件会写入测试数据，不得指向业务数据库。
- 日常开发基线为 `test`；未经明确授权不合入 `main`、不发布、不推送到公开远程仓库。
