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

## 排行榜和用量审核

Token 榜和费用榜都按上海自然日统计。服务端先筛选有资格的工具来源、排除隔离时段，再按时间、来源、模型和各项 Token 数去重。同一签名在多台设备出现时，取单台设备上最多的记录数，保留同一台设备上不同项目的合法用量。费用使用最新价目表和去重后的模型日统计。费用榜只计入能估出正费用的模型，Token 榜仍包含无报价模型的 Token。

隔离或恢复会在同一事务内更新审核决定、受影响的日统计和榜单缓存版本，并立即使全球榜快照失效。若重建期间版本变化，服务端会重新计算一次。再次冲突时只返回实时查询结果，不写入缓存。

个人用量历史保留。计算新成就和结算新榜单时排除已隔离用量，恢复后在下一次计算时重新计入。审核异步执行，已经发放的成就和已经结算的名次不会自动追回或重排。

### 审核任务

- 用量和任务同时提交到 PostgreSQL。每个用户、来源、上海自然日只保留一条待处理任务。连续上传合并 20 秒，普通合并最多延后两分钟。相同用量重传不打断在途审核或重置退避。已完成的窗口可再次检查审核策略。用量变化导致在途结果失效时，重审排在已就绪任务之后。
- 会话按起止时间与上海自然日的交集入队，修改时同时覆盖新旧区间。计算生成速率时只看与当日生成桶重叠的有效会话。只有会话都在当日内、没有并行、覆盖所有生成桶，且会话生成总量与桶生成总量一致时，本地规则才可按极端速率自动隔离。分批上传导致证据不足时仍可交给模型或人工审核。
- 零 Token 桶不参与审核触发、重复率或跨设备统计。计分仍按每个签名保留单台设备最多的记录数，统计额外设备时每组互相复制的设备只扣除一个固定基准设备。
- 30 分钟和 1 小时的生成量峰值在当日内计算。7 日总量、14 日和 30 日的活跃日中位数来自审核日之前的合格日统计。历史回填按记录日期比较。审核结果复用以相同窗口的数据和审核策略为准。
- 默认关闭自动审核。服务端仍会将明显的结构异常记为 `shadow`，不调用模型或自动隔离。开启审核后的 `shadow` 模式只观察。仅在开启审核且选择 `enforce` 时，确定性规则可独立执行时段隔离，缺少模型凭据或证据不足的可疑记录交给人工审核。整账号排除始终由管理员决定。
- 模型只接收统计特征及少量用量样本。设备 ID、主机名和项目标识不发往审核模型。本地日志无法独立证明服务商实际计费。
- 常驻 Next.js Node 服务启动时自动恢复任务，无需额外服务。每进程串行处理，空闲时每 10 秒检查一次，进程退出后未完成的租约在 5 分钟后可重新领取。模型调用不占用数据库事务。处理期间用量、隔离范围或审核策略发生变化时，旧结果不会覆盖新状态。
- 模型票数不足时保留审核记录，队列按 30、60、120、240 秒退避。相同用量和策略最多评估 5 轮，之后原样重传不会重置次数。数据库等内部故障会继续重试，间隔最长 1 小时。更正或删除用量后不再触发规则的待审记录会归档。该风险消失后再次出现时会重新审核。人工结论保留，已生效的隔离仍需管理员解除。
- 整账号排除期间，该账号的所有审核任务都保留在队列中，包括新日期和新来源。解除排除后恢复异步处理。局部隔离期间替换或清零用量也会重审。若全天判定为待审，只有隔离范围外的用量独立达到触发条件时，才会单独列出提醒。该提醒只展示范围外的用量统计，证据指纹和模型重试仍对应同一来源的整天数据。批准仅解除与该审核 ID、用户和来源关联的隔离。
- 保留原隔离时，最新证据和原隔离依据（`featuresJson.retainedQuarantine`）分开记录。升级前跨多天或多来源的隔离保留原判定，各来源和上海日期最新重审的用量摘要见 `featuresJson.reassessedWindows`。被新证据取代的旧版提醒会归档并标记 `featuresJson.superseded`，无法再操作。列表和按天数自动归档使用最近更新时间，`pending_review` 不按天数归档。
- 单条审核操作 `POST /api/admin/moderation/reviews/[id]` 需携带列表返回的 `inputHash` 和 `updatedAt`（旧记录的 `inputHash` 可为 `null`）。证据或记录变化时返回 HTTP 409 和 `REVIEW_CONFLICT`。刷新并核对新证据后再操作，不能自动重放旧决定。
- 管理员可通过 `GET /api/admin/moderation/reviews` 返回的 `jobs` 查看任务总数、运行中数量、重试数量和最早入队时间。运行中和重试中可以重叠。积压时检查 Web 日志中的 `[moderation]` 和 `moderation_job.lastError`。需要常驻 Node 进程，按请求唤醒的部署不能保障空闲时处理任务。

### 首次升级

迁移 `20261224190000_deduplicated_model_days_and_moderation_jobs` 会扫描历史 `UsageBucket`，按当前来源资格和隔离规则回填模型日统计并校正 Token 日统计。后续迁移 `20261224220000_leaderboard_snapshot_version` 初始化快照版本表。迁移不会把所有历史用量发给模型。建议先备份，在低峰期暂停旧版写入，运行 `pnpm migrate` 后再启动新版，确认两榜和任务积压情况。回填在事务中执行，失败时检查迁移日志并按 Prisma 的失败迁移流程恢复。若切回旧版写入，再升级时需要补算期间变更的模型日统计。

## 校验命令

```bash
pnpm --filter ./web lint
pnpm --filter ./web typecheck
pnpm --filter ./web test
pnpm --filter ./web build
pnpm --filter ./web exec prisma validate
```
