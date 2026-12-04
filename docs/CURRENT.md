# SMS Gateway 现行规格基线

本文件是仓库唯一现行基线。外部契约、目录职责、存储或通道规划变化时，须与代码在同一次提交更新。

## M1 的范围

M1 提供可运行的工程与存储底座：Node.js 26 原生 ESM TypeScript、Hono、Zod v4 和 Drizzle ORM。`tsc --noEmit` 作严格类型检查，不构建 JavaScript。发信 API、回执入口、鉴权、限流、熔断和管理看板不在 M1 实现范围内。

- `GET /healthz` 返回 HTTP 200，JSON 形如 `{"ok":true,"status":"ok","storageDriver":"sqlite","defaultProvider":"mock"}`。它报告已完成启动的进程配置，不逐次探测数据库或短信厂商。
- `SIGINT` 和 `SIGTERM` 会停止接收 HTTP 请求、等待已接收请求结束，再关闭存储连接。

## 目录职责

| 路径 | 职责 |
| --- | --- |
| `src/app.ts`、`src/server.ts` | Hono 路由、进程启动及资源生命周期 |
| `src/config/` | Zod 环境变量解析和生产启动护栏 |
| `src/repositories/types.ts` | 领域类型与统一存储契约 |
| `src/repositories/memory/`、`src/repositories/drizzle/` | 内存实现、数据库实现、方言 Schema 与初始迁移 |
| `src/repositories/seed-data.ts` | 仅供开发和测试使用的脱敏示例 |
| `src/utils/` | 共享应用错误等基础工具 |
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

## 首批通道规划（尚未实现发送）

- `mock`：本地模拟；`webhook`：通用 HTTP 通道。
- `aliyun`、`tencent`、`huawei`：阿里云、腾讯云、华为云。
- `yunpian`、`chuanglan`：云片、创蓝。
- `twilio`、`aws-sns`、`vonage`：国际通道。

## 环境变量与验证

- `.env.example` 提供完整变量清单与脱敏占位值；运行时解析器以 `src/config/env.ts` 为准。示例文件不会被自动加载，可用 `node --env-file=.env src/server.ts` 显式载入。
- `TRUST_PROXY` 默认关闭；它和 `SEED_DEMO_DATA` 接受 `true` / `1` 与 `false` / `0`。不显式设置种子开关时，非生产启用、生产禁用。
- 生产启动禁止 `mock`、`memory`、空值或弱占位管理凭据；管理员密码至少 8 字符、会话密钥至少 24 字符；PostgreSQL 必须提供 `postgres://` 或 `postgresql://` URL。
- `npm run check` 顺序运行开源脱敏扫描、TypeScript 检查和 Node 测试。默认验证 Memory、内存 SQLite、临时文件 SQLite 写入并重开以及 `/healthz`。可将 `TEST_DATABASE_URL` 指向**已迁移的空白一次性本地 PostgreSQL 测试库**，让共享套件额外验证 PostgreSQL；该套件会写入测试数据，不得指向业务数据库。
- 日常开发基线为 `test`；未经明确授权不合入 `main`、不发布、不推送到公开远程仓库。
