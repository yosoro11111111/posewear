// 衣姿 PoseWear 画图服务端端点（对齐 Flow2API / yosoro-paint API_REFERENCE.md）：
// 上游地址与密钥在 functions/api/paint.config.js（由 CI 从 GitHub Secrets 生成，不入仓库、不下发浏览器）。
// 浏览器只看到 /api/paint 与口令头；口令校验、密钥注入与结果图代理都在本函数内完成。
// 支持：
// - GET /api/paint               -> 转发 GET /v1/models（测试连接）
// - GET /api/paint?action=status -> 转发 GET /api/astrbot/status（节点健康摘要）
// - GET /api/paint?img=<url>     -> 安全代理下载上游结果图（仅限 F2A_BASE 同源 /tmp/*、/api/studio/assets/* 与 flow-content.google）
// - POST /api/paint              -> 转发 POST /v1/chat/completions（强制 stream: true，透传 X-Request-Id 与 SSE 流）
import { F2A_BASE, F2A_KEY, PAINT_PASS } from './paint.config.js';

const BASE = String(F2A_BASE || '').replace(/\/+$/, '');
const ORIGIN = (() => { try { return new URL(BASE).origin; } catch { return ''; } })();

// 每 isolate 内存限流（尽力而为）：口令爆破防护 + 基本用量控制
const RL = new Map(), WIN = 60e3, MAX_API = 20, MAX_IMG = 40;
function limited(ip, kind = 'api') {
  const now = Date.now(), key = kind + '|' + ip;
  let e = RL.get(key);
  if (!e || now - e.t > WIN) { e = { t: now, n: 0 }; RL.set(key, e); }
  e.n++;
  if (RL.size > 5000) for (const [x, v] of RL) if (now - v.t > WIN) RL.delete(x);
  return e.n > (kind === 'img' ? MAX_IMG : MAX_API);
}

const j = (s, m) => new Response(JSON.stringify({ error: { message: m } }), {
  status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});

function allowedImageUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.username || u.password) return null;
  if (ORIGIN && u.origin === ORIGIN && (/^\/tmp\//.test(u.pathname) || /^\/api\/studio\/assets\/[a-f0-9]+$/i.test(u.pathname))) {
    return u;
  }
  if (u.protocol === 'https:' && !u.port && u.hostname === 'flow-content.google') {
    return u;
  }
  return null;
}

function passthroughHeaders(r, extra) {
  const out = new Headers(extra);
  const rid = r.headers.get('x-request-id');
  if (rid) out.set('x-request-id', rid);
  return out;
}

export async function onRequest(ctx) {
  const { request } = ctx;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
  const reqUrl = new URL(request.url);
  const imgParam = request.method === 'GET' ? reqUrl.searchParams.get('img') : null;
  const ip = request.headers.get('cf-connecting-ip') || '0';
  if (limited(ip, imgParam ? 'img' : 'api')) return j(429, '请求过于频繁，请稍后再试');

  const pass = request.headers.get('x-paint-pass') || '';
  if (!pass) return j(401, '请先在设置里输入画图口令');
  if (pass !== PAINT_PASS) return j(403, '口令不正确，请在设置里重新输入');

  const h = { Authorization: 'Bearer ' + F2A_KEY };
  const clientRid = request.headers.get('x-request-id');
  if (clientRid) h['X-Request-Id'] = clientRid.slice(0, 32);

  try {
    if (request.method === 'GET') {
      if (imgParam) {
        const target = allowedImageUrl(imgParam);
        if (!target) return j(403, '该图片地址不在允许范围内');
        const r = await fetch(target.toString(), { redirect: 'manual' });
        const ct = r.headers.get('content-type') || '';
        if (!r.ok || !/^image\//.test(ct)) return j(502, '结果图片下载失败');
        return new Response(r.body, {
          status: 200,
          headers: passthroughHeaders(r, {
            'content-type': ct,
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          }),
        });
      }
      if (reqUrl.searchParams.get('action') === 'status' && ORIGIN) {
        const r = await fetch(ORIGIN + '/api/astrbot/status', { headers: h });
        return new Response(r.body, {
          status: r.status,
          headers: passthroughHeaders(r, {
            'content-type': r.headers.get('content-type') || 'application/json',
            'cache-control': 'no-store',
          }),
        });
      }
      const r = await fetch(BASE + '/models', { headers: h });
      return new Response(r.body, {
        status: r.status,
        headers: passthroughHeaders(r, {
          'content-type': r.headers.get('content-type') || 'application/json',
          'cache-control': 'no-store',
        }),
      });
    }
    if (request.method === 'POST') {
      let body;
      try { body = JSON.parse(await request.text()); } catch { return j(400, '请求体格式不正确'); }
      // 强制流式：Function 立刻把响应头与 SSE 数据流转发给客户端，长时间生成不会被边缘掐断
      body.stream = true;
      const r = await fetch(BASE + '/chat/completions', {
        method: 'POST',
        headers: Object.assign(h, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
      });
      const ct = r.headers.get('content-type') || 'text/event-stream';
      const isStream = /event-stream/i.test(ct);
      return new Response(r.body, {
        status: r.status,
        headers: passthroughHeaders(r, Object.assign(
          { 'content-type': ct, 'cache-control': isStream ? 'no-cache' : 'no-store' },
          isStream ? { 'x-accel-buffering': 'no' } : {}
        )),
      });
    }
    return j(405, '只支持 GET / POST');
  } catch {
    return j(502, '画图服务暂时不可用，请稍后重试');
  }
}
