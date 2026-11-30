const HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Monkiaski</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: -apple-system, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif;
    color: #1a1a2e;
    background: #f7f7fb;
    line-height: 1.6;
  }
  header {
    background: linear-gradient(135deg, #4f46e5, #7c3aed 55%, #db2777);
    color: #fff;
    padding: 96px 24px 88px;
    text-align: center;
  }
  header h1 { font-size: 52px; letter-spacing: 2px; }
  header p { margin-top: 16px; font-size: 19px; opacity: 0.92; }
  header .tag {
    display: inline-block;
    margin-bottom: 20px;
    padding: 6px 14px;
    border: 1px solid rgba(255,255,255,0.55);
    border-radius: 999px;
    font-size: 13px;
    letter-spacing: 1px;
  }
  main { max-width: 960px; margin: 0 auto; padding: 56px 24px 72px; }
  .cards {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 20px;
  }
  .card {
    background: #fff;
    border-radius: 16px;
    padding: 28px 24px;
    box-shadow: 0 6px 24px rgba(26, 26, 46, 0.07);
  }
  .card h2 { font-size: 20px; margin-bottom: 10px; }
  .card p { color: #55556a; font-size: 15px; }
  .info {
    margin-top: 40px;
    background: #fff;
    border-radius: 16px;
    padding: 24px;
    box-shadow: 0 6px 24px rgba(26, 26, 46, 0.07);
    font-size: 15px;
    color: #55556a;
  }
  .info strong { color: #1a1a2e; }
  footer {
    text-align: center;
    padding: 28px 16px 40px;
    color: #8a8a9e;
    font-size: 13px;
  }
  @media (max-width: 600px) {
    header h1 { font-size: 36px; }
    header { padding: 64px 20px 56px; }
  }
</style>
</head>
<body>
<header>
  <span class="tag">Cloudflare Workers</span>
  <h1>Monkiaski</h1>
  <p>一个跑在 Cloudflare Workers 上的小站，简单、快速、随时在线。</p>
</header>
<main>
  <section class="cards">
    <div class="card">
      <h2>快速</h2>
      <p>页面由全球边缘节点直接返回，不经过源站，打开就是一瞬间的事。</p>
    </div>
    <div class="card">
      <h2>简单</h2>
      <p>没有数据库、没有服务器，全部逻辑都在这一个 Worker 里，好改也好维护。</p>
    </div>
    <div class="card">
      <h2>随时在线</h2>
      <p>跟着 Cloudflare 的网络走，部署一次，全球都能访问。</p>
    </div>
  </section>
  <section class="info">
    <strong>访问信息：</strong><span id="meta">正在读取…</span>
  </section>
</main>
<footer>© 2026 Monkiaski · Powered by Cloudflare Workers</footer>
<script>
  fetch("/api/meta")
    .then((r) => r.json())
    .then((d) => {
      document.getElementById("meta").textContent =
        "你来自 " + (d.country || "未知地区") + "，由 " + (d.colo || "未知") + " 节点响应，时间 " + d.time + "。";
    })
    .catch(() => {
      document.getElementById("meta").textContent = "由 Cloudflare Workers 响应。";
    });
</script>
</body>
</html>`;

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/api/meta") {
      const data = {
        country: request.cf?.country || null,
        colo: request.cf?.colo || null,
        time: new Date().toISOString(),
      };
      return Response.json(data);
    }

    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    return new Response(HTML, {
      headers: { "content-type": "text/html;charset=UTF-8" },
    });
  },
};
