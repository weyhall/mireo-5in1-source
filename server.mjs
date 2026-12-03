// 单端口 HTTP 服务：把 Mireo Worker 逻辑跑在 Node 上
// 既用于本地调试，也是线上部署入口（监听 $PORT，绑定 0.0.0.0）
import http from 'node:http';
import worker from './worker.js';

const PORT = Number(process.env.PORT) || 8787;
const env = process.env.API_KEY ? { API_KEY: process.env.API_KEY } : {};

const server = http.createServer(async (req, res) => {
  const host = req.headers.host || `127.0.0.1:${PORT}`;
  const url = `http://${host}${req.url}`;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;

  try {
    const r = await worker.fetch(
      new Request(url, { method: req.method, headers: req.headers, body }),
      env
    );
    const buf = Buffer.from(await r.arrayBuffer());
    const headers = {};
    r.headers.forEach((v, k) => (headers[k] = v));
    res.writeHead(r.status, headers);
    res.end(buf);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'internal', message: e.message } }));
  }
});

server.keepAliveTimeout = 65000;
server.listen(PORT, '0.0.0.0', () => console.log(`listening on 0.0.0.0:${PORT}`));
