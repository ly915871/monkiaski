// uaesa-mail — Cloudflare Workers 网页邮箱（域名 uaesa.me）
//
// 收信：Cloudflare Email Routing 把邮件交给 email() 处理器，原文存 R2，
//       元数据存 D1，网页收件箱里查看。
// 发信：Resend API（https://api.resend.com/emails）。
//
// 注意：这不是 IMAP 邮箱，只有一个网页收件箱；发信地址固定为下面的
// DEFAULT_FROM（改成你想用的地址即可，必须是已在 Resend 验证过的域名下的地址）。
//
// 需要的绑定（wrangler.toml）：D1 -> DB，R2 -> MAIL
// 需要的 Secrets（Cloudflare 后台设置，不要写进代码）：
//   INBOX_PASSWORD  收件箱登录密码（必填，否则无法登录）
//   RESEND_API_KEY  Resend API Key（可选；不设则发信返回 503）

import PostalMime from 'postal-mime';

// ===== 可改配置 =====
// 默认发件地址：改这里即可（收信地址是 catch-all，任意 @uaesa.me 都进同一个收件箱）。
const DEFAULT_FROM = 'monkiaski@uaesa.me';

// 会话 cookie 有效期：30 天（秒）。
const SESSION_MAX_AGE = 60 * 60 * 24 * 30;

// UI 页面的 Content-Security-Policy。
// 注：spec 要求 default-src 'self'；但本页所有 JS 都是内联的，default-src 会
// 禁掉内联脚本，所以必须再加 script-src 'unsafe-inline'，否则收件箱完全无法工作。
const CSP =
  "default-src 'self'; script-src 'unsafe-inline'; img-src data: https:; style-src 'unsafe-inline'; frame-ancestors 'none'";

// ---------- 小工具 ----------

// HTML 转义（所有服务端渲染的用户可控字符串都要经过它）。
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c]);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function getSessionCookie(request) {
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(/(?:^|;\s*)session=([^;]+)/);
  return m ? m[1] : null;
}

// 会话 cookie 的值 = 密码的 SHA-256 hex。请求带对了才算已登录。
async function isAuthed(request, env) {
  if (!env.INBOX_PASSWORD) return false;
  const session = getSessionCookie(request);
  if (!session) return false;
  return session === (await sha256Hex(env.INBOX_PASSWORD));
}

function sessionCookieHeader(value, maxAge = SESSION_MAX_AGE) {
  return `session=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

// ---------- 邮件 HTML 清洗 ----------
// 注意：这是基于正则的轻量清洗，不是 DOMPurify 级别的完整清洗。
// 防御纵深：收件箱里 HTML 正文还会被放进 sandbox iframe 展示。
function sanitizeHtml(html) {
  if (!html) return '';
  let out = String(html);
  // 去掉整块危险标签（含内容）
  out = out.replace(
    /<(script|style|iframe|object|embed|form|base|link|meta|title|noscript)[\s\S]*?<\/\1\s*>/gi,
    '',
  );
  out = out.replace(/<(script|style|iframe|object|embed|form|base|link|meta|title|noscript)[^>]*\/?>/gi, '');
  // 去掉 on* 事件属性
  out = out.replace(/\s+on\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  // href/src 只保留 http/https/mailto/data:image/#，其余（javascript: 等）替换为 #
  out = out.replace(/(\s+(?:href|src)\s*=\s*["']?)([^"'\s>]+)/gi, (m, pre, url) => {
    if (/^(https?:|mailto:|data:image\/|#)/i.test(url.trim())) return m;
    return `${pre}#`;
  });
  return out;
}

// ---------- MIME 解析（收信和读信共用） ----------

async function parseRawEmail(arrayBuffer) {
  const parsed = await new PostalMime().parse(arrayBuffer);
  const from = parsed.from || {};
  const to = (parsed.to || []).map((a) => a.address).filter(Boolean);
  return {
    messageId: parsed.messageId || null,
    fromAddr: from.address || '',
    fromName: from.name || '',
    toAddrs: to,
    subject: parsed.subject || '',
    text: parsed.text || '',
    html: parsed.html || '',
    date: parsed.date || null,
    attachments: (parsed.attachments || []).map((a) => ({
      filename: a.filename || 'attachment',
      mimeType: a.mimeType || 'application/octet-stream',
      content: a.content, // Uint8Array
      size: a.content ? a.content.byteLength : 0,
    })),
  };
}

// ---------- 页面 ----------

function loginPage(errorMsg = '') {
  return new Response(
    `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>登录 - uaesa.me 邮箱</title>
<style>
body{font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#f4f6f8;color:#222;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
.card{background:#fff;border:1px solid #e3e6ea;border-radius:10px;padding:28px 32px;width:320px;box-shadow:0 4px 20px rgba(0,0,0,.06)}
h1{font-size:20px;margin:0 0 4px}
p.sub{color:#666;font-size:13px;margin:0 0 20px}
label{display:block;font-size:14px;margin:12px 0 6px}
input{width:100%;box-sizing:border-box;padding:9px 10px;font-size:15px;border:1px solid #c9d1d9;border-radius:6px}
button{width:100%;margin-top:18px;padding:10px;font-size:15px;background:#2563eb;color:#fff;border:0;border-radius:6px;cursor:pointer}
button:hover{background:#1d4ed8}
.err{color:#b91c1c;background:#fef2f2;border:1px solid #fecaca;border-radius:6px;padding:8px 10px;font-size:13px;margin-bottom:12px}
</style>
</head>
<body>
<div class="card">
<h1>uaesa.me 邮箱</h1>
<p class="sub">请输入收件箱密码</p>
${errorMsg ? `<div class="err">${esc(errorMsg)}</div>` : ''}
<form method="post" action="/login">
<label for="password">密码</label>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
<button type="submit">登录</button>
</form>
</div>
</body>
</html>`,
    {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': CSP,
      },
    },
  );
}

function inboxPage() {
  // 注意：下面 <script> 里的客户端代码刻意不用模板字符串（反引号），
  // 避免和外层模板字符串冲突；统一用单引号 + 拼接。
  return new Response(
    `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>收件箱 - uaesa.me 邮箱</title>
<style>
*{box-sizing:border-box}
body{font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#f4f6f8;color:#222;margin:0;height:100vh;display:flex;flex-direction:column}
header{display:flex;align-items:center;gap:12px;padding:10px 16px;background:#fff;border-bottom:1px solid #e3e6ea}
header h1{font-size:18px;margin:0;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
header button,button{padding:7px 12px;font-size:14px;border:1px solid #c9d1d9;background:#fff;border-radius:6px;cursor:pointer}
header button.primary,button.primary{background:#2563eb;color:#fff;border-color:#2563eb}
button:hover{filter:brightness(.97)}
.search{padding:8px 16px;background:#fff;border-bottom:1px solid #e3e6ea}
.search input{width:100%;padding:8px 10px;font-size:14px;border:1px solid #c9d1d9;border-radius:6px}
main{flex:1;display:flex;min-height:0}
.list{width:360px;max-width:45%;border-right:1px solid #e3e6ea;overflow-y:auto;background:#fff}
.item{padding:10px 12px;border-bottom:1px solid #eef1f4;cursor:pointer}
.item:hover{background:#f6f8fa}
.item.active{background:#eaf1fe}
.item.unread .item-subj{font-weight:700}
.item-top{display:flex;justify-content:space-between;gap:8px}
.item-from{font-size:13px;color:#333;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.item-time{font-size:12px;color:#888;flex:none}
.item-subj{font-size:14px;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.item-snip{font-size:13px;color:#777;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.empty{padding:24px;text-align:center;color:#888;font-size:14px}
.pane{flex:1;overflow-y:auto;padding:16px 20px;background:#fff}
.pane-empty{color:#888;text-align:center;margin-top:80px}
.pane h2{font-size:18px;margin:0 0 8px;word-break:break-word}
.meta{font-size:13px;color:#555;line-height:1.7;border-bottom:1px solid #eee;padding-bottom:10px;margin-bottom:12px;word-break:break-all}
.meta b{color:#222}
.pane-actions{margin-bottom:12px;display:flex;gap:8px;flex-wrap:wrap}
.body-text{white-space:pre-wrap;word-break:break-word;font-size:14px;line-height:1.7}
iframe.html-body{width:100%;height:480px;border:1px solid #e3e6ea;border-radius:6px;background:#fff}
.atts{margin-top:14px;border-top:1px solid #eee;padding-top:10px;font-size:14px}
.atts a{display:block;margin:4px 0;color:#2563eb}
.compose{position:fixed;right:16px;bottom:16px;width:520px;max-width:calc(100vw - 32px);background:#fff;border:1px solid #d5dae0;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.15);padding:16px;z-index:10}
.compose h2{font-size:16px;margin:0 0 10px}
.compose label{display:block;font-size:13px;margin:8px 0 4px}
.compose input,.compose textarea{width:100%;padding:8px 10px;font-size:14px;border:1px solid #c9d1d9;border-radius:6px}
.compose-actions{display:flex;gap:8px;margin-top:12px}
#send-status{font-size:13px;margin-top:8px;color:#b91c1c}
#send-status.ok{color:#15803d}
@media (max-width:720px){.list{width:100%;max-width:none}.pane{display:none}.pane.show{display:block;position:fixed;inset:0;z-index:5}}
</style>
</head>
<body>
<header>
<h1>uaesa.me 邮箱</h1>
<button id="btn-compose" class="primary">写信</button>
<button id="btn-refresh">刷新</button>
<button id="btn-logout">退出</button>
</header>
<div class="search"><input id="q" type="search" placeholder="搜索发件人 / 主题…" autocomplete="off"></div>
<main>
<section id="list" class="list"><div class="empty">加载中…</div></section>
<section id="pane" class="pane"><div class="pane-empty">选择一封邮件查看</div></section>
</main>
<div id="compose" class="compose" hidden>
<h2>写信</h2>
<label>收件人<input id="c-to" type="email" placeholder="someone@example.com" required></label>
<label>主题<input id="c-subject" type="text"></label>
<label>正文<textarea id="c-text" rows="10"></textarea></label>
<div class="compose-actions">
<button id="btn-send" class="primary">发送</button>
<button id="btn-cancel">取消</button>
</div>
<div id="send-status"></div>
</div>
<script>
var messages = [];
var currentId = null;

function $(s) { return document.querySelector(s); }

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function fmtTime(ts) {
  var d = new Date(ts);
  var now = new Date();
  function p(n) { return String(n).padStart(2, '0'); }
  if (d.toDateString() === now.toDateString()) return p(d.getHours()) + ':' + p(d.getMinutes());
  return (d.getMonth() + 1) + '-' + d.getDate() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

async function api(path, opts) {
  var r = await fetch(path, opts);
  if (r.status === 401) { location.href = '/login'; throw new Error('unauthorized'); }
  return r;
}

async function loadList() {
  var r = await api('/api/messages');
  var data = await r.json();
  messages = data.messages || [];
  renderList();
}

function renderList() {
  var q = ($('#q').value || '').trim().toLowerCase();
  var list = $('#list');
  list.innerHTML = '';
  var filtered = messages.filter(function (m) {
    if (!q) return true;
    return (m.from_addr + ' ' + (m.from_name || '') + ' ' + (m.subject || '') + ' ' + (m.to_addr || '')).toLowerCase().indexOf(q) !== -1;
  });
  if (!filtered.length) {
    list.innerHTML = '<div class="empty">没有邮件</div>';
    return;
  }
  filtered.forEach(function (m) {
    var div = document.createElement('div');
    div.className = 'item' + (m.read ? '' : ' unread') + (m.id === currentId ? ' active' : '');
    div.innerHTML = '<div class="item-top"><span class="item-from">' + esc(m.from_name ? m.from_name + ' &lt;' + m.from_addr + '&gt;' : (m.direction === 'out' ? '发给 ' + m.to_addr : m.from_addr)) + '</span><span class="item-time">' + fmtTime(m.received_at) + '</span></div>' +
      '<div class="item-subj">' + (m.direction === 'out' ? '↗ ' : '') + esc(m.subject || '(无主题)') + (m.has_attachments ? ' 📎' : '') + '</div>' +
      '<div class="item-snip">' + esc(m.snippet || '') + '</div>';
    div.onclick = function () { openMessage(m.id); };
    list.appendChild(div);
  });
}

function setReadLocal(id, read) {
  messages.forEach(function (m) { if (m.id === id) m.read = read ? 1 : 0; });
  renderList();
}

async function openMessage(id) {
  currentId = id;
  renderList();
  var r = await api('/api/messages/' + encodeURIComponent(id));
  if (!r.ok) { $('#pane').innerHTML = '<div class="pane-empty">读取失败</div>'; return; }
  var m = await r.json();
  var pane = $('#pane');
  pane.classList.add('show');
  pane.innerHTML = '';
  var h = document.createElement('h2');
  h.textContent = m.subject || '(无主题)';
  pane.appendChild(h);
  var meta = document.createElement('div');
  meta.className = 'meta';
  meta.innerHTML = '<b>发件人：</b>' + esc(m.from_name ? m.from_name + ' <' + m.from_addr + '>' : m.from_addr) + '<br>' +
    '<b>收件人：</b>' + esc(m.to_addr || '') + '<br>' +
    '<b>时间：</b>' + esc(new Date(m.received_at).toLocaleString()) + (m.message_id ? '<br><b>Message-ID：</b>' + esc(m.message_id) : '');
  pane.appendChild(meta);
  var actions = document.createElement('div');
  actions.className = 'pane-actions';
  actions.innerHTML = '<button id="btn-reply">回复</button>' +
    '<button id="btn-toggle-read">' + (m.read ? '标记未读' : '标记已读') + '</button>' +
    '<button id="btn-delete">删除</button>' +
    (m.direction === 'in' ? '<button id="btn-raw">下载原文 .eml</button>' : '');
  pane.appendChild(actions);
  if (m.text) {
    var pre = document.createElement('div');
    pre.className = 'body-text';
    pre.textContent = m.text;
    pane.appendChild(pre);
  }
  if (m.html) {
    var frame = document.createElement('iframe');
    frame.className = 'html-body';
    frame.setAttribute('sandbox', '');
    frame.srcdoc = m.html;
    pane.appendChild(frame);
  }
  if (!m.text && !m.html) {
    var none = document.createElement('div');
    none.className = 'pane-empty';
    none.textContent = '(无正文)';
    pane.appendChild(none);
  }
  if (m.attachments && m.attachments.length) {
    var atts = document.createElement('div');
    atts.className = 'atts';
    atts.innerHTML = '<b>附件：</b>';
    m.attachments.forEach(function (a) {
      var link = document.createElement('a');
      link.href = '/api/messages/' + encodeURIComponent(id) + '/attachment/' + a.index;
      link.textContent = a.filename + ' (' + Math.round(a.size / 1024) + ' KB)';
      atts.appendChild(link);
    });
    pane.appendChild(atts);
  }
  document.getElementById('btn-reply').onclick = function () { replyTo(m); };
  document.getElementById('btn-toggle-read').onclick = async function () {
    await api('/api/messages/' + encodeURIComponent(id) + '/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ read: m.read ? 0 : 1 }),
    });
    setReadLocal(id, m.read ? 0 : 1);
    openMessage(id);
  };
  document.getElementById('btn-delete').onclick = async function () {
    if (!confirm('确定删除这封邮件吗？')) return;
    await api('/api/messages/' + encodeURIComponent(id) + '/delete', { method: 'POST' });
    currentId = null;
    pane.classList.remove('show');
    pane.innerHTML = '<div class="pane-empty">选择一封邮件查看</div>';
    loadList();
  };
  var rawBtn = document.getElementById('btn-raw');
  if (rawBtn) rawBtn.onclick = function () {
    window.open('/api/messages/' + encodeURIComponent(id) + '/raw', '_blank');
  };
  if (!m.read) {
    await api('/api/messages/' + encodeURIComponent(id) + '/read', { method: 'POST' });
    setReadLocal(id, 1);
  }
}

function replyTo(m) {
  var subj = m.subject || '';
  if (subj && subj.indexOf('Re:') !== 0) subj = 'Re: ' + subj;
  $('#c-to').value = m.direction === 'out' ? m.to_addr : m.from_addr;
  $('#c-subject').value = subj;
  $('#c-text').value = '';
  $('#send-status').textContent = '';
  $('#send-status').className = '';
  $('#compose').hidden = false;
  $('#c-text').focus();
}

function showCompose() {
  $('#c-to').value = '';
  $('#c-subject').value = '';
  $('#c-text').value = '';
  $('#send-status').textContent = '';
  $('#send-status').className = '';
  $('#compose').hidden = false;
  $('#c-to').focus();
}

async function sendMail() {
  var to = $('#c-to').value.trim();
  var subject = $('#c-subject').value;
  var text = $('#c-text').value;
  var status = $('#send-status');
  if (!to) { status.textContent = '请填写收件人。'; return; }
  status.textContent = '发送中…';
  status.className = '';
  var r = await api('/api/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: to, subject: subject, text: text }),
  });
  var data = await r.json().catch(function () { return {}; });
  if (!r.ok) {
    status.textContent = '发送失败：' + (data.message || data.error || ('HTTP ' + r.status));
    return;
  }
  status.textContent = '已发送。';
  status.className = 'ok';
  setTimeout(function () { $('#compose').hidden = true; }, 800);
  loadList();
}

document.getElementById('btn-compose').onclick = showCompose;
document.getElementById('btn-refresh').onclick = loadList;
document.getElementById('btn-logout').onclick = function () { location.href = '/logout'; };
document.getElementById('btn-cancel').onclick = function () { $('#compose').hidden = true; };
document.getElementById('btn-send').onclick = sendMail;
document.getElementById('q').addEventListener('input', renderList);
loadList();
</script>
</body>
</html>`,
    {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': CSP,
      },
    },
  );
}

// ---------- 登录 ----------

async function handleLogin(request, env) {
  if (!env.INBOX_PASSWORD) {
    return loginPage(
      '未设置 INBOX_PASSWORD，请在 Cloudflare 后台为该 Worker 设置 Secret 后重新部署。',
    );
  }
  let form;
  try {
    form = await request.formData();
  } catch {
    return loginPage('提交无效，请重试。');
  }
  const password = String(form.get('password') || '');
  if (!password || (await sha256Hex(password)) !== (await sha256Hex(env.INBOX_PASSWORD))) {
    return loginPage('密码错误。');
  }
  return new Response(null, {
    status: 302,
    headers: {
      Location: '/inbox',
      'Set-Cookie': sessionCookieHeader(await sha256Hex(env.INBOX_PASSWORD)),
    },
  });
}

// ---------- API ----------

async function listMessages(env) {
  const { results } = await env.DB.prepare(
    `SELECT id, direction, from_addr, from_name, to_addr, subject, snippet,
            received_at, read, has_attachments
     FROM messages ORDER BY received_at DESC LIMIT 100`,
  ).all();
  return json({ messages: results || [] });
}

async function getMessage(env, id) {
  const row = await env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(id).first();
  if (!row) return { row: null, response: json({ error: 'not_found' }, 404) };
  if (!row.r2_key) {
    // 已发邮件：正文存在 D1 里
    return {
      row,
      response: json({
        id: row.id,
        direction: row.direction,
        message_id: row.message_id,
        from_addr: row.from_addr,
        from_name: row.from_name,
        to_addr: row.to_addr,
        subject: row.subject,
        received_at: row.received_at,
        read: row.read,
        has_attachments: row.has_attachments,
        text: row.body_text || '',
        html: null,
        attachments: [],
      }),
    };
  }
  const obj = await env.MAIL.get(row.r2_key);
  if (!obj) return { row, response: json({ error: 'not_found', message: '原文已不存在。' }, 404) };
  const parsed = await parseRawEmail(await obj.arrayBuffer());
  return {
    row,
    parsed,
    response: json({
      id: row.id,
      direction: row.direction,
      message_id: row.message_id,
      from_addr: row.from_addr,
      from_name: row.from_name,
      to_addr: row.to_addr,
      subject: row.subject,
      received_at: row.received_at,
      read: row.read,
      has_attachments: row.has_attachments,
      text: parsed.text,
      html: sanitizeHtml(parsed.html),
      attachments: parsed.attachments.map((a, i) => ({
        index: i,
        filename: a.filename,
        contentType: a.mimeType,
        size: a.size,
      })),
    }),
  };
}

async function handleSend(request, env) {
  if (!env.RESEND_API_KEY) {
    return json(
      {
        error: 'sending_not_configured',
        message: '未设置 RESEND_API_KEY，无法发信。请在 Cloudflare 后台设置该 Secret 后重新部署。',
      },
      503,
    );
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid_json', message: '请求不是合法 JSON。' }, 400);
  }
  const to = String(body.to || '').trim();
  const subject = String(body.subject || '');
  const text = String(body.text || '');
  const html = body.html ? String(body.html) : undefined;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return json({ error: 'invalid_to', message: '收件地址无效。' }, 400);
  }
  if (!subject && !text) {
    return json({ error: 'empty_message', message: '主题和正文不能都为空。' }, 400);
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from: DEFAULT_FROM, to: [to], subject, text, html }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return json(
      {
        error: 'resend_failed',
        message: (data && data.message) || `Resend 返回 HTTP ${res.status}`,
      },
      502,
    );
  }
  const id = crypto.randomUUID();
  const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 200);
  await env.DB.prepare(
    `INSERT INTO messages (id, message_id, direction, from_addr, from_name, to_addr,
       subject, snippet, body_text, received_at, read, has_attachments, size, r2_key)
     VALUES (?, ?, 'out', ?, '', ?, ?, ?, ?, ?, 1, 0, ?, NULL)`,
  )
    .bind(id, data.id || null, DEFAULT_FROM, to, subject, snippet, text, Date.now(), text.length)
    .run();
  return json({ success: true, id });
}

// ---------- fetch 路由 ----------

async function handleFetch(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  // 登录 / 登出（不需要鉴权）
  if (path === '/login') {
    if (request.method === 'GET') return loginPage();
    if (request.method === 'POST') return handleLogin(request, env);
    return new Response('Method Not Allowed', { status: 405 });
  }
  if (path === '/logout') {
    return new Response(null, {
      status: 302,
      headers: { Location: '/login', 'Set-Cookie': sessionCookieHeader('', 0) },
    });
  }

  // 其余一律需要鉴权
  const authed = await isAuthed(request, env);
  const isApi = path.startsWith('/api/');
  if (!authed) {
    if (isApi) return json({ error: 'unauthorized' }, 401);
    return Response.redirect(new URL('/login', request.url), 302);
  }

  if (path === '/') {
    return Response.redirect(new URL('/inbox', request.url), 302);
  }
  if (path === '/inbox') {
    if (request.method !== 'GET') return new Response('Method Not Allowed', { status: 405 });
    return inboxPage();
  }
  if (path === '/api/messages' && request.method === 'GET') {
    return listMessages(env);
  }
  if (path === '/api/send' && request.method === 'POST') {
    return handleSend(request, env);
  }

  // /api/messages/:id/attachment/:index
  const attMatch = path.match(/^\/api\/messages\/([^/]+)\/attachment\/(\d+)$/);
  if (attMatch && request.method === 'GET') {
    const { row, parsed, response } = await getMessage(env, attMatch[1]);
    if (!row || !parsed) return response;
    const att = parsed.attachments[Number(attMatch[2])];
    if (!att) return json({ error: 'not_found' }, 404);
    const safeName = att.filename.replace(/["\r\n]/g, '_');
    return new Response(att.content, {
      headers: {
        'Content-Type': att.mimeType,
        'Content-Disposition': `attachment; filename="${safeName}"`,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  // /api/messages/:id/raw | /read | /delete | （无后缀 = 全文）
  const msgMatch = path.match(/^\/api\/messages\/([^/]+)(?:\/(read|delete|raw))?$/);
  if (msgMatch) {
    const id = msgMatch[1];
    const action = msgMatch[2];
    if (!action && request.method === 'GET') {
      const { response } = await getMessage(env, id);
      return response;
    }
    if (action === 'raw' && request.method === 'GET') {
      const row = await env.DB.prepare('SELECT r2_key FROM messages WHERE id = ?').bind(id).first();
      if (!row || !row.r2_key) return json({ error: 'not_found' }, 404);
      const obj = await env.MAIL.get(row.r2_key);
      if (!obj) return json({ error: 'not_found' }, 404);
      return new Response(obj.body, {
        headers: {
          'Content-Type': 'message/rfc822',
          'Content-Disposition': `attachment; filename="${id}.eml"`,
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    if (action === 'read' && request.method === 'POST') {
      let read = 1;
      try {
        const b = await request.json();
        if (b && (b.read === 0 || b.read === 1)) read = b.read;
      } catch {
        // 无 body 时默认标记已读
      }
      await env.DB.prepare('UPDATE messages SET read = ? WHERE id = ?').bind(read, id).run();
      return json({ success: true, read });
    }
    if (action === 'delete' && request.method === 'POST') {
      const row = await env.DB.prepare('SELECT r2_key FROM messages WHERE id = ?').bind(id).first();
      await env.DB.prepare('DELETE FROM messages WHERE id = ?').bind(id).run();
      if (row && row.r2_key) await env.MAIL.delete(row.r2_key);
      return json({ success: true });
    }
  }

  return json({ error: 'not_found' }, 404);
}

// ---------- 入口 ----------

export default {
  fetch: handleFetch,

  // 收信：Email Routing 把邮件交给这里。注意 message.raw 只能消费一次，
  // 所以先读进 buffer，再从 buffer 解析；存 R2 和 D1 任何一步失败都重抛，
  // 让发件方收到退信，而不是悄悄丢信。
  async email(message, env, ctx) {
    let raw;
    try {
      raw = await new Response(message.raw).arrayBuffer();
    } catch (err) {
      console.error('read raw email failed', err);
      throw err;
    }
    try {
      const parsed = await parseRawEmail(raw);
      const id = crypto.randomUUID();
      const r2Key = `raw/${id}.eml`;
      await env.MAIL.put(r2Key, raw);
      const snippet = (parsed.text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      await env.DB.prepare(
        `INSERT INTO messages (id, message_id, direction, from_addr, from_name, to_addr,
           subject, snippet, body_text, received_at, read, has_attachments, size, r2_key)
         VALUES (?, ?, 'in', ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?, ?)`,
      )
        .bind(
          id,
          parsed.messageId,
          parsed.fromAddr,
          parsed.fromName,
          parsed.toAddrs.join(', '),
          parsed.subject,
          snippet,
          Date.now(),
          parsed.attachments.length > 0 ? 1 : 0,
          raw.byteLength,
          r2Key,
        )
        .run();
      console.log(`stored incoming email ${id} from ${parsed.fromAddr}`);
    } catch (err) {
      console.error('store incoming email failed', err);
      throw err;
    }
  },
};
