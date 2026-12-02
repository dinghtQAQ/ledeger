# 使用 GitHub Actions 驱动生产部署

**Status: accepted**

生产部署由 `.github/workflows/deploy.yml` 驱动。`main` 分支收到新提交后，工作流先运行类型检查、单元测试、发布门禁、迁移校验和浏览器测试，再从 GitHub Environment 的 Secrets/Variables 生成临时的生产 Wrangler 配置和 Worker 密钥文件，执行远程 D1 migration，最后把 Worker 和密钥一起部署到 Cloudflare。

选择这一方式是为了让生产部署不再依赖某台电脑上的未提交配置文件，同时保留 ADR-0005 的边界：个人 D1 ID、密钥和密码不进入仓库。

## Consequences

- 生产配置的唯一来源是 GitHub Environment `production` 的 Secrets/Variables，不再手工维护本地的 `wrangler.production.jsonc`。
- CI 生成的 `wrangler.production.jsonc` 和 `.wrangler/production-secrets.json` 只存在于当次 runner，部署结束后删除，且都被 `.gitignore` 覆盖。
- 每次 `main` 部署都会先执行远程 D1 migration；migration 必须保持可重复应用。
- Worker 密钥通过 `wrangler deploy --secrets-file` 随版本提交，首次部署也不会出现 Worker 已上线但没有密码或 Turnstile 私钥的窗口。
- Cloudflare Workers Builds 不应再对同一仓库执行生产部署，否则一次合并会触发两次发布。
- 本地开发仍使用 `.dev.vars`；它不参与生产部署。
