# SMS Gateway 现行架构与规格基线

> 本文件是仓库内唯一现行规格真源；任何核心业务、接口契约、模块边界、通道清单或部署形态变更，须在同一次 Git commit 同步更新。

## 1. 系统定位与技术栈

- **定位**：面向多项目团队与独立开发者的轻量自建统一短信网关。让业务系统只对接一套标准发信接口，集中处理签名鉴权、模板渲染、防重复发送、限流熔断、通道切换、回执追踪与审计看板。
- **当前状态**：项目骨架已初始化（第 0 阶段），待在项目会话内确认首版技术栈、存储选型与首批内置通道后开始核心模块迁移与实现。
- **计划技术栈（待项目内拍板确认）**：
  - 服务端：Node.js 20+（ESM）+ Express 5 + Zod（延续轻依赖设计，或按确认结果调整）
  - 存储：Memory（开发/测试）+ MySQL（可选补齐 SQLite 零配置单机模式）
  - 容器化：Dockerfile + Docker Compose 一键启动
- **校验与测试命令**：`npm run check`（包含开源脱敏扫描 `npm run check:sanitize` 与自动化测试 `npm test`）

## 2. 目录所有权与依赖方向

| 目录 | 唯一职责 | 允许依赖 | 禁止依赖 |
|---|---|---|---|
| `src/routes` / `src/controllers` / `src/middlewares` / `public/admin` | HTTP 入口、请求校验、轻量管理界面 | `src/services`、`src/utils` | 直接写核心发信规则、直连数据库或直接实例化具体短信厂商 |
| `src/services` | 鉴权、模板渲染、幂等控制、限流、熔断护栏、并发控制、回执与审计编排 | 抽象仓储接口、抽象渠道接口、`src/utils` | Express 请求对象细节、具体数据库 SQL、特定厂商协议 |
| `src/providers` | 可插拔短信服务商适配器（统一发送与回执接口） | 厂商官方 HTTP API / 轻 SDK、`src/utils` | 反向依赖 `src/services` 或 `src/controllers` |
| `src/repositories` | 存储层实现（Memory / MySQL / SQLite 等） | 数据库驱动、连接配置 | 反向依赖业务编排与入口层 |
| `scripts` | 数据库迁移、示例种子、脱敏门禁等运维工具脚本 | 公共配置与模块 | 写入私有客户或生产环境数据 |

## 3. 外部契约硬边界

- **对外接口**：规划前缀 `/api/v1/*`（发送短信、查询状态）、`/healthz`（健康检查）、`/admin`（管理看板），待首版实现落盘后锁定详细 Schema。
- **核心数据表**：`partners`（接入应用）、`partner_ip_whitelist`（出口 IP 白名单）、`templates`（短信模板）、`message_requests`（发信请求与唯一 `request_id` 幂等约束）、`delivery_reports`（回执记录）——待首版迁移 SQL 落盘后锁定。
- **环境变量清单**：唯一源为根目录 `.env.example`。

## 4. 核心业务规则（单一事实源索引）

- 开源脱敏防泄密扫描：`scripts/check-sanitization.mjs`（随 `npm run check` 自动执行）
- 核心业务规则索引将在发信引擎、鉴权、幂等、熔断与多通道适配器迁入后逐条登记。

## 5. 待在项目内拍板的首版设计项

1. **首版内置通道范围**：推荐 `Mock（本地调试）` + `阿里云短信` + `腾讯云短信` + `通用 HTTP / IT1688 可选插件`。
2. **默认存储方案**：是否保留 MySQL 并新增 SQLite 单文件模式，让开源用户一条 Docker 命令零外部数据库跑起来。
3. **看板与部署形态**：是否沿用单文件轻量后台页 + Docker Compose 打包发布。

## 6. 开发与发布约定

- 开发分支：`test`；发布分支：`main`（需授权合并与打 Tag）。
- 仓库定位：纯开源干净仓库，独立于任何私有业务系统历史记录。
