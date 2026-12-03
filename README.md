# ledeger

Cloudflare Worker 的 TypeScript 基线，使用 Hono 处理 HTTP 接口，使用 D1 持久化数据。

## 本地开发

环境要求：Node.js 24+、pnpm 10+。

```bash
pnpm install
pnpm dev
```

开发服务器默认地址为 `http://localhost:8787`。

常用命令：

```bash
pnpm run cf-typegen       # 根据 wrangler.jsonc 生成 Worker 运行时类型
pnpm run typecheck        # 检查 Worker 和测试的 TypeScript 类型
pnpm run test             # 在 workerd 运行测试
pnpm run test:watch       # 监听模式运行测试
pnpm run check            # 类型检查 + 测试，作为合并前门禁
pnpm run deploy:dry-run   # 检查部署产物，不发布
pnpm run deploy           # 发布到 Cloudflare Workers
```

新增或修改 Wrangler bindings 后，先运行 `pnpm run cf-typegen`，再运行 `pnpm run check`。

当前接口：

- `GET /`：返回 Worker smoke response
- `GET /health`：返回 Hono JSON 健康状态
- `GET /health/db`：通过 D1 执行 `SELECT 1`，验证数据库 binding
- `GET /openapi.json`：OpenAPI 3.0 文档
- `GET /docs`：Swagger UI 交互式 API 文档
- `POST /entries`：创建收入、支出或到期支出（必须携带 Bearer 鉴权和 `Idempotency-Key`）
- `GET /entries`：游标分页，支持 `from`、`to`、`category`、`sort` 和 `limit`
- `GET /entries/:id`：查询单笔账目
- `DELETE /entries/:id`：执行一次完整冲正，不物理删除
- `POST /entries/:id/pay`：将到期支出标记为已付款

设计记录：

- [领域词汇表](CONTEXT.md)
- [需求访谈与设计树](docs/ledger-design-log.md)
- [架构决策记录](docs/adr/)

## 记账规则

- 账目类型为 `income`、`expense`、`due_expense`。
- 金额必须使用十进制字符串，且为正数；输入超过 4 位小数时按半入规则舍入到 4 位。
- D1 以四位小数整数单位作为金额的唯一存储源；响应中的 `amount` 由该单位还原，`displayAmount` 默认显示三位小数。
- 冲正会保留原记录，并在同一 D1 batch 中写入等额反向记录；同一账目只能冲正一次。
- 到期支出有 `unpaid`、`paid`、`cancelled` 状态；冲正会将原到期支出置为 `cancelled`，付款只改变状态，不创建重复账目。
- 数据库时间保存为 UTC；日期筛选按 `LEDGER_TIMEZONE` 解释，默认 `Asia/Shanghai`。

业务接口鉴权：

```text
Authorization: Bearer <LEDGER_API_KEY>
```

`/health`、`/health/db`、`/docs`、`/openapi.json` 公开访问；业务接口未配置或未提供正确密钥时返回 `403`。

## 发布流程

1. 从 `main` 创建功能分支，提交代码并运行 `pnpm run check`。
2. 创建 Pull Request，合并前确认检查通过。
3. 合并到 `main` 后，GitHub Actions 自动运行 `.github/workflows/deploy.yml`。它会执行类型检查、测试、迁移校验和浏览器测试，再预检生产构建、应用远程 D1 migration 并部署 Worker。如果配置了生产域名，发布后还会检查 Worker 能否查询 D1。
4. 需要回滚时，使用 Wrangler 的版本回滚命令：

   ```bash
   pnpm exec wrangler rollback
   ```

生产部署只由这个 GitHub Actions 工作流负责。请在 Cloudflare 控制台关闭同一仓库的 Workers Builds 生产部署，避免一次合并触发两次发布。

工作流可以通过 `workflow_dispatch` 手动重跑，手动运行时需要选择 `main` 分支。同一时间只允许一个部署，连续触发时不会并发修改生产环境。

## 配置与密钥

- 公共 Worker 配置放在 `wrangler.jsonc`；`wrangler.production.example.jsonc` 是 CI 生成生产配置时使用的模板，不再需要复制成本地文件。
- GitHub 仓库的 `production` Environment 提供部署和构建所需的值。GitHub Actions 会临时生成 `wrangler.production.jsonc`，部署结束后删除。
- 本地开发仍使用 `.dev.vars`，实际值不提交；它和生产部署配置互不影响。
- D1 binding 名称为 `DB`，数据库名为 `ledeger-db`。
- 业务表通过 `migrations/0001_entries.sql` 创建；不要在请求处理器中执行建表。
- 尚未声明 KV、Durable Objects、R2 或其他 bindings；等业务需求确定后再添加。

本地开发变量可参考已提交的 `.dev.vars.example`，实际值放在未提交的 `.dev.vars`：

```text
LEDGER_API_KEY=replace-with-a-local-secret
LEDGER_TIMEZONE=Asia/Shanghai
```

在 GitHub 仓库的 `Settings → Environments → production` 中配置以下值。仓库级 Secrets/Variables 也能被工作流读取，但放在 `production` Environment 更容易限制谁能触发生产发布。

| 名称 | 类型 | 必填 | 用途 |
| --- | --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | Secret | 是 | 允许工作流部署 Worker、读取账号信息并写 D1 |
| `CLOUDFLARE_D1_DATABASE_ID` | Secret | 是 | 生产 D1 的 `database_id`，填入生成的 Wrangler 配置 |
| `CLOUDFLARE_ACCOUNT_ID` | Variable | 是 | 生产 Worker 和 D1 所在的 Cloudflare 账号 |
| `VITE_TURNSTILE_SITE_KEY` | Variable | 是 | 构建前端时写入的 Turnstile 公钥，必须与生产域名匹配 |
| `LEDGER_TIMEZONE` | Variable | 否 | 工资周期和日期筛选使用的时区，默认 `Asia/Shanghai` |
| `PRODUCTION_HEALTHCHECK_ORIGIN` | Variable | 否 | 已绑定到 Worker 的 HTTPS 域名，例如 `https://ledger.example.com`。工作流发布后访问 `/health/db`，检查线上 Worker 和 D1；留空时跳过 |

`CLOUDFLARE_API_TOKEN` 至少需要目标账号的 Workers Scripts 编辑、D1 编辑和账号信息读取权限。创建 D1 后在 Cloudflare 控制台或 `pnpm exec wrangler d1 create ledeger-db` 的输出里取 `database_id`，填进 GitHub Secret。

生产配置显式关闭 `workers.dev`，生产域名在 Cloudflare 控制台绑定。

生产 Worker 的 `Settings → Variables and Secrets` 管理运行时密钥。启用 `keep_vars` 后，部署会保留控制台已有的配置。

| 名称 | 必填 | 用途 |
| --- | --- | --- |
| `LEDGER_PASSWORD` | 是 | 网站登录密码 |
| `TURNSTILE_SECRET_KEY` | 是 | Turnstile 服务端私钥，已有的 `TURNSTILE_SECRET` 也可用 |
| `LEDGER_API_KEY` | 否 | 兼容 Bearer API 调用的密钥 |

`VITE_TURNSTILE_SITE_KEY` 使用同一个 Turnstile widget 的公钥。GitHub Actions 在构建前端时就需要它，读取 GitHub Environment Variable。

生产发布门禁保持在发布脚本里：

- `TURNSTILE_VERIFY_URL` 只用于本地测试 stub，生产环境不要配置。
- 发布脚本会先构建 SPA，检查 `dist/index.html`、静态资源和 `ASSETS` 绑定，再执行 Wrangler 部署；缺少生产公钥或误用测试 key 会明确失败。
- 工作流会在部署前用临时本地 D1 完整执行 migration 两次，确认 migration 可重复应用。
- Worker 的 `assets.directory` 指向 `dist`，且必须设置 `binding: "ASSETS"` 与 `run_worker_first: true`。未知 API 路径保持 JSON 404，非 API 的 SPA 路径由同一 Worker 回退到 `index.html`。

首次创建 D1 数据库（只需执行一次）：

```bash
pnpm exec wrangler d1 create ledeger-db
```

将命令输出的 `database_id` 写入 GitHub Secret `CLOUDFLARE_D1_DATABASE_ID`，然后运行：

```bash
pnpm run cf-typegen
pnpm run check
```

首次登录 Cloudflare：

```bash
pnpm exec wrangler login
```

本地登录只用于调试和回滚。没有本地登录也能由 GitHub Actions 使用 API Token 完成生产部署。
