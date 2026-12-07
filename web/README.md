# tokenarena web

Next.js 16 App Router Web 应用，负责：

- 用户注册 / 登录
- better-auth session 管理
- CLI API key 管理
- usage 数据 ingest
- `/usage` 仪表盘展示

## 必需环境变量

在 `web/.env`（或使用 Docker Compose 时的仓库根目录 `.env`）中配置：

```bash
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/token_arena
BETTER_AUTH_SECRET=your-secret
BETTER_AUTH_URL=http://localhost:3000
AUTH_MODE=self-hosted
```

## 可选环境变量

- `ADMIN_EMAILS` / `ADMIN_USERNAMES`：可选，逗号分隔的管理员邮箱或用户名（默认无管理员，也可在数据库设置 `user.role = 'admin'` 后进入 `/admin` 管理面板热更新 OAuth、站点集成与排行榜风控配置）。

```bash
# 数据库连接池与事务超时
DB_POOL_MAX=10
TRANSACTION_TIMEOUT=15000

# 本地 Prisma migrate dev / 数据库集成测试（仅开发与测试使用）
SHADOW_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/token_arena_shadow
VERIFY_DATABASE_URL=postgresql://test:test@localhost:5432/tokenarena_test
ALLOW_PRODUCTION_SEED=0

# 反向代理真实客户端 IP 解析（仅在可信代理后按需配置）
BETTER_AUTH_TRUSTED_PROXIES=
BETTER_AUTH_IP_ADDRESS_HEADERS=cf-connecting-ip,x-real-ip

# 对外站点 Origin（默认回退到 BETTER_AUTH_URL；优先使用服务端 APP_ORIGIN）
APP_ORIGIN=https://your-domain.com
NEXT_PUBLIC_APP_ORIGIN=https://your-domain.com

# 容器运行时与构建信息
RUN_MIGRATIONS_ON_START=true
NEXT_PUBLIC_APP_VERSION=dev

# 分析统计（留空或省略则不注入脚本）
GA_SECRET=G-XXXXXXXXXX
CLARITY_ID=your-project-id

# 微信分享（留空或省略则禁用）
WECHAT_OPEN_APP_ID=
WECHAT_OPEN_APP_SECRET=
```

`GA_SECRET` 用于注入 Google Analytics 4（`gtag`）脚本；未配置时不会注入。

当 `AUTH_MODE=production` 时，还需要按需配置 OAuth 提供商环境变量：

```bash
DISCORD_CLIENT_ID=
DISCORD_CLIENT_SECRET=
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
GITLAB_BASE_URL=
GITLAB_CLIENT_ID=
GITLAB_CLIENT_SECRET=
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
LINUXDO_CLIENT_ID=
LINUXDO_CLIENT_SECRET=
WATCHA_CLIENT_ID=
WATCHA_CLIENT_SECRET=
```

如果是自建 GitLab 实例，额外说明如下：

- `GITLAB_BASE_URL` 支持 `https://gitlab.com` 或你的自建 GitLab 地址
- GitLab OAuth 回调地址：`http://localhost:3000/api/auth/oauth2/callback/gitlab`

## 本地运行

```bash
pnpm install
pnpm --filter ./web dev
```

默认访问：

- `http://localhost:3000/register`
- `http://localhost:3000/login`
- `http://localhost:3000/usage`

## 典型联调流程

1. 注册一个新账号
2. 登录后在 `/usage` 右上角打开 `Settings`
3. 在设置弹窗里创建一个 CLI API key，并设置账户时区与项目模式
4. 在仓库根目录执行：

```bash
pnpm --filter ./cli dev -- init
pnpm --filter ./cli dev -- sync
```

5. 回到 `/usage` 查看统计和分组分析

## 校验命令

```bash
pnpm --filter ./web lint
pnpm --filter ./web typecheck
pnpm --filter ./web test
pnpm --filter ./web build
pnpm --filter ./web exec prisma validate
```
