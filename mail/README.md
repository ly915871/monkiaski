# uaesa-mail — Cloudflare Workers 网页邮箱（域名 uaesa.me）

自建网页邮箱，跑在 Cloudflare Workers 上：收信走 Email Routing，原文存 R2，
元数据存 D1，网页收件箱里查看；发信走 Resend API。

> 注意：这不是 IMAP 邮箱，只有一个网页收件箱（不能加到 Apple Mail / Outlook 里）。
> 收件是 catch-all：任意 `@uaesa.me` 的地址发来的邮件都进同一个收件箱。
> 默认发件地址是 `admin@uaesa.me`（在 `src/index.js` 顶部 `DEFAULT_FROM` 改）。

## 目录

- `src/index.js` — Worker 全部代码（`fetch` 收件箱 UI + JSON API，`email` 收信处理器）
- `wrangler.toml` — Worker 配置（D1 绑定 `DB`，R2 绑定 `MAIL`）
- `migrations/0001_init.sql` — D1 建表（`messages`）
- `package.json` — 依赖只有 `postal-mime`（解析 MIME）

## 部署前准备：绑定与 Secrets

### 1. D1 数据库

```bash
npx wrangler d1 create uaesa-mail-db
```

把返回的 `database_id` 填到 `wrangler.toml` 里替换占位符
（`00000000-0000-0000-0000-000000000000`）。

### 2. R2 存储桶

在 Cloudflare 后台 R2 里建一个名为 `uaesa-mail-raw` 的桶
（或 `npx wrangler r2 bucket create uaesa-mail-raw`）。

### 3. Secrets（Cloudflare 后台 → 该 Worker → Settings → Variables → Secrets）

| Secret | 必填 | 说明 |
|---|---|---|
| `INBOX_PASSWORD` | 是 | 收件箱登录密码。没设就无法登录（登录页会明确提示）。 |
| `RESEND_API_KEY` | 否 | Resend API Key。不设则发信返回 503，收信和查看不受影响。 |

## 部署（GitHub 导入，和 monkiaski 同一个仓库）

Cloudflare Workers & Pages → Create → Workers → Import a repository，
选 `ly915871/monkiaski` 仓库，**Root directory 填 `mail`**，
Build command 填 `npm install`，Deploy command 填 `npx wrangler deploy`。
首次部署后 wrangler 会自动执行 `migrations/` 里的建表 SQL。

也可以本地部署：

```bash
npm install
npx wrangler deploy
```

## 部署后还需要在后台做的事

### A. 域名接入 Cloudflare（DNS 现在还在 Porkbun）

1. Cloudflare 后台 Add site，填 `uaesa.me`（Free 计划）。
2. 拿到 Cloudflare 给的两个 nameserver，去 Porkbun 的域名管理里把
   nameserver 改成它们；等 DNS 生效（一般几分钟到几小时）。

### B. Email Routing 收信规则（catch-all）

Cloudflare 后台 → 域名 `uaesa.me` → Email → Email Routing：

1. 先按向导启用 Email Routing（会提示加必要的 DNS 记录，照着加）。
2. Routing rules 里建一条 **Catch-all** 规则：Action 选 **Send to a Worker**，
   目标选这个 `uaesa-mail` Worker。不要选转发到邮箱地址。
3. MX 记录按向导给的值配好（Cloudflare 会自动处理，一般是
   `route1.mx.cloudflare.net` 等三条）。

之后所有发到 `@uaesa.me` 的邮件都会进 Worker，存进 R2/D1，网页收件箱可见。

### C. Resend 发信（可选，不配也能收信）

1. 注册 [Resend](https://resend.com)（免费版 100 封/天、3000 封/月）。
2. Resend 后台 Domains → Add Domain，填 `uaesa.me`，按提示在 Cloudflare DNS
   里加 SPF / DKIM / DMARC 三条 TXT 记录，等验证通过。
3. API Keys 里建一个 Key（权限 Send），填到 Worker 的 `RESEND_API_KEY` Secret，
   重新部署。
4. 发件地址固定为 `admin@uaesa.me`（`src/index.js` 顶部改）。

## 本地开发测试

```bash
npm install
cp .dev.vars.example .dev.vars   # 填一个测试密码 INBOX_PASSWORD=...
# 注意：wrangler dev --local 不会自动跑 migrations，首次先手动执行一次建表：
npx wrangler d1 execute uaesa-mail-db --local --file migrations/0001_init.sql
npx wrangler dev --local         # 本地模拟 D1/R2，不用登录 Cloudflare
```

本地模拟收信（wrangler 自带）：

```bash
curl -X POST 'http://localhost:8787/cdn-cgi/local/email?from=sender@example.com&to=admin@uaesa.me' \
  --data-binary @test.eml
```

然后浏览器打开 http://localhost:8787 登录查看。

## 安全说明

- 登录会话 = 密码的 SHA-256，存在 HttpOnly + Secure + SameSite=Lax 的 cookie 里，30 天有效。
- 邮件 HTML 正文在返回前做过轻量清洗（去 script/iframe/form/on* 属性/javascript: 链接），
  且在收件箱里放在 `sandbox` iframe 中展示。清洗是正则级别的，不是 DOMPurify，
  不要用它打开不可信邮件里的可疑链接。
- CSP：`default-src 'self'; script-src 'unsafe-inline'; img-src data: https:; style-src 'unsafe-inline'; frame-ancestors 'none'`
  （加 `script-src 'unsafe-inline'` 是因为页面 JS 全部内联，否则会被 `default-src 'self'` 禁掉）。
