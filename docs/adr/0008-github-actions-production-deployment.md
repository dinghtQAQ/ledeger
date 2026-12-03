# 使用 GitHub Actions 驱动生产部署

**Status: accepted**

生产部署由 `.github/workflows/deploy.yml` 驱动。`main` 分支收到新提交后，工作流先运行类型检查、单元测试、迁移校验和浏览器测试，再从 GitHub Environment 的 Secrets/Variables 生成临时的生产 Wrangler 配置。生产构建通过预检后，工作流执行远程 D1 migration，然后部署 Worker。

选择这一方式是为了让生产部署不再依赖某台电脑上的未提交配置文件，同时保留 ADR-0005 的边界：个人 D1 ID、密钥和密码不进入仓库。

## Consequences

- 构建和部署所需的值放在 GitHub Environment `production` 的 Secrets/Variables。
- CI 生成的 `wrangler.production.jsonc` 只存在于当次 runner，部署结束后删除，且由 `.gitignore` 排除。
- 每次 `main` 部署都会先执行远程 D1 migration；migration 必须保持可重复应用。
- 登录密码、Turnstile 私钥和可选的 Bearer API 密钥由 Cloudflare Worker 管理。生产配置启用 `keep_vars`，发布时保留控制台已有的配置。
- Cloudflare Workers Builds 不应再对同一仓库执行生产部署，否则一次合并会触发两次发布。
- 本地开发仍使用 `.dev.vars`；它不参与生产部署。
