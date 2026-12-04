# SMS Gateway（轻量自建统一短信网关）

简体中文 | [English](./README.md)

面向多项目团队和独立开发者的轻量自建短信网关。业务系统通过同一套 HTTP API 发送验证码和业务通知。网关在 Node 26 上直接运行 TypeScript，使用 Hono、Zod v4 和 Drizzle，支持 SQLite 与 PostgreSQL。

- HMAC 请求签名、应用 IP 白名单、时间戳校验和一次性 nonce，防止请求重放。
- `requestId` 全局唯一，避免重复提交。同一业务内容重试时，应保留业务单号并使用新的 nonce 和时间戳。
- IP／应用双层限流，每个通道独立控制并发和熔断；这些风控状态不在进程间共享。
- 集中渲染模板并校验变量，提供发送与回执审计，以及轻量自适应管理看板（包含看板的版本可访问 `/admin`）。
- OpenAPI 3.1 文档位于 [`/openapi.json`](http://127.0.0.1:3000/openapi.json)。

## 30 秒快速开始

### 本地启动：SQLite + mock

使用 Node 26，在仓库根目录运行：

```sh
npm install && npm start
```

另开一个终端执行 `curl -fsS http://127.0.0.1:3000/healthz`。SQLite 会自动初始化到 `./data/sms-gateway.db`，`mock` 不会发送真实短信。若版本包含管理看板，请在启动前设置 `ADMIN_PASSWORD` 和 `ADMIN_SESSION_SECRET`，再打开[管理页](http://127.0.0.1:3000/admin)。不要将开发实例暴露到公网。

### Docker Compose：SQLite 或 PostgreSQL

使用 Docker Compose v2.24 或更高版本（支持可选 `.env`）。默认只启动网关，端口 3000 仅绑定回环地址，SQLite 数据持久化到 `sms_gateway_data`：

```sh
docker compose up --build -d
curl -fsS http://127.0.0.1:3000/healthz
```

如果服务尚未启动完毕，等 `docker compose ps` 显示 `healthy` 后再试。切换到独立 PostgreSQL 组合前，先执行 `docker compose down` 停止 SQLite 组合。用 mock 模式在本地体验 PostgreSQL：

```sh
POSTGRES_PASSWORD="$(openssl rand -hex 24)" NODE_ENV=development SMS_PROVIDER=mock \
  docker compose -f docker-compose.postgres.yml up --build -d
```

需要反复启动时，将生成的 URL 安全 `POSTGRES_PASSWORD` 放入不公开的 `.env` 并始终复用。改变变量不会修改已有数据库角色的密码。PostgreSQL 16 不对宿主机发布端口；数据库健康后运行一次迁移，迁移成功后才启动网关。未显式覆盖时，该组合默认使用 `NODE_ENV=production`。生产启动前，先在 `.env` 中配置真实短信通道与管理凭据。若复制 `.env.example` 给 Compose 使用，请删除 `SQLITE_PATH` 或指向 `/app/data` 下的文件，确保 SQLite 数据写入命名卷。`docker compose down` 会保留命名卷；删除卷则会丢失存储的数据。

### 签名发信与查单

请在刚初始化的**本地非容器**默认 SQLite 实例上运行示例，演示应用仅允许回环来源。宿主机访问容器时，网关看到的来源可能是 Docker 网桥；生产环境应为应用配置实际可信来源，不要放宽演示白名单。

```sh
base=http://127.0.0.1:3000/api/v1
app=demo-app
secret=demo-secret-replace-in-prod  # 仅供公开演示
request_id="demo-$(node -p 'crypto.randomUUID()')"
sign() {
  printf '%s' "$1" | node -e '
    const { createHmac } = require("node:crypto");
    const { readFileSync } = require("node:fs");
    process.stdout.write(createHmac("sha256", process.argv[1]).update(readFileSync(0)).digest("hex"));
  ' "$secret"
}

ts=$(date +%s)
nonce=$(node -p 'crypto.randomUUID()')
payload=$(printf '{"appId":"%s","mobile":"13800138000","nonce":"%s","requestId":"%s","templateCode":"LOGIN_CODE","timestamp":%s,"vars":{"code":"123456"}}' "$app" "$nonce" "$request_id" "$ts")
curl -fsS "$base/messages/send" -H 'Content-Type: application/json' \
  --data "${payload%\}},\"signature\":\"$(sign "$payload")\"}"
printf '\n'

ts=$(date +%s)
nonce=$(node -p 'crypto.randomUUID()')
query=$(printf '{"appId":"%s","nonce":"%s","operation":"query","requestId":"%s","timestamp":%s}' "$app" "$nonce" "$request_id" "$ts")
curl -fsS "$base/messages/$request_id" \
  -H "X-App-Id: $app" -H "X-Timestamp: $ts" -H "X-Nonce: $nonce" -H "X-Signature: $(sign "$query")"
printf '\n'
```

签名原文是各层对象键按字典序排序的紧凑 JSON，不含 `signature` 字段或末尾换行；时间戳为 Unix 秒。示例的 shell 拼接仅适用于固定演示参数；生产客户端应使用 JSON 库序列化和转义，不要把密钥放进命令行参数。供应商接收不代表终端送达。查单使用 `data.requestId`（业务单号），顶层 `requestId` 是追踪 ID。重试和回调细节见[接口契约](./docs/CURRENT.md)。

## 首批内置通道

八个厂商适配器按对接时的官方 HTTP 协议实现；这些适配器和通用 HTTP Webhook 均使用原生 `fetch`，无需厂商 SDK。九个非 mock 通道均有模拟测试，尚未验证真实账号发信和真实回执联调。欢迎社区提交脱敏验证结果或 PR。

| 通道 | 对接方式 | 验证状态 |
| --- | --- | --- |
| `mock` | 本地模拟发信和回执 | 离线流程已验证 |
| `aliyun` | 阿里云短信 | 模拟 HTTP 测试；实发待验证 |
| `tencent` | 腾讯云短信 | 模拟 HTTP 测试；实发待验证 |
| `huawei` | 华为云消息与短信 | 模拟 HTTP 测试；实发待验证 |
| `yunpian` | 云片短信 | 模拟 HTTP 测试；实发待验证 |
| `chuanglan` | 创蓝 253 短信 | 模拟 HTTP 测试；实发待验证 |
| `twilio` | Twilio Messaging | 模拟 HTTP 测试；实发待验证 |
| `aws-sns` | Amazon SNS SMS | 模拟 HTTP 测试；实发待验证 |
| `vonage` | Vonage SMS API | 模拟 HTTP 测试；实发待验证 |
| `webhook` | 可配置 HTTP 适配器 | 模拟 HTTP 测试；真实下游联调待验证 |

二期候选通道（供社区讨论，尚未实现）：MessageBird（Bird）、Telnyx、Sinch。各通道能力可能不同，所需变量见[通道配置矩阵](./docs/CURRENT.md#m3-首批通道)。

## 环境变量与生产安全护栏

完整变量见 [`.env.example`](./.env.example)。Compose 会读取 `.env`；`npm start` 不会自动读取。需要显式载入时，执行 `node --env-file=.env src/server.ts`。

| 配置项 | 使用建议 |
| --- | --- |
| `NODE_ENV`、`HOST`、`PORT`、`TRUST_PROXY` | 生产设为 `production`。仅在网关无法直连、可信代理会覆盖转发头时启用代理信任。 |
| `ADMIN_USERNAME`、`ADMIN_PASSWORD`、`ADMIN_SESSION_SECRET` | 设置独立强密码（至少 8 字符）和随机会话密钥（至少 24 字符），为管理入口启用 TLS 并限制访问。 |
| `STORAGE_DRIVER`、`SQLITE_PATH`、`DATABASE_URL`、`SEED_DEMO_DATA` | 持久化并备份数据。关闭演示数据，不要将已写入演示数据的数据库用于生产；自行配置应用、IP 白名单和已审核模板。不使用 Compose 时，先导出 `DATABASE_URL`，再执行 `node scripts/migrate-postgres.ts`。 |
| `SMS_PROVIDER`、通道专用变量、`DELIVERY_WEBHOOK_SECRET` | 配置真实默认通道及凭据，并设置回执令牌；兼容时优先用 `x-webhook-token` 请求头。 |
| `SIGNATURE_WINDOW_SECONDS`、`IP_RATE_LIMIT_*`、`PARTNER_RATE_LIMIT_*`、`PROVIDER_MAX_CONCURRENCY`、`CIRCUIT_BREAKER_*` | 按业务流量和厂商额度调整签名时间误差、限流、并发及熔断。 |

生产启动拒绝 `mock`、`memory`、弱密码或占位管理凭据，以及默认通道不完整或使用占位值的配置。请使用 TLS 和密钥管理，严禁提交真实凭据、手机号或私有部署信息。`/healthz` 返回进程状态，不主动探测数据库或厂商。

## 本地检查与贡献

运行 `npm run check` 执行脱敏扫描、TypeScript 检查和自动化测试。要同时测试 PostgreSQL，将 `DATABASE_URL` 和 `TEST_DATABASE_URL` 指向同一个**一次性空白** PostgreSQL 16 测试库，先执行 `node scripts/migrate-postgres.ts`，再运行 `npm run check`。测试会写入样本数据，禁止指向业务库。

## 合规与免责声明

本项目仅用于合法的验证码和业务通知短信统一接入与风控。使用者须自行遵守当地电信、隐私和反垃圾短信法规，按要求取得用户授权，完成通道备案、签名登记和模板审核。严禁用于垃圾短信或违规群发。

[MIT 开源协议](./LICENSE)
