// テスト用の配信サーバー。本番の配信先の癖を再現する。
// - mode "pages": Cloudflare Pages と同じく /index.html を / へ転送する
// - mode "plain": tsuzuki (Hono の serveStatic) と同じく転送しない
// どちらも存在しないファイルには index.html を 200 で返し (SPA 扱い)、assets/ は immutable にする。
// 状態 (配信する版など) はテストから set() で切り替える。
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.bin': 'application/octet-stream',
};

export function startServer() {
  const state = { dir: '', base: '/', mode: 'pages', swSuffix: '', manifestDir: '' };
  const isFile = (path) => existsSync(path) && statSync(path).isFile();

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);
    if (!pathname.startsWith(state.base)) {
      res.writeHead(404).end();
      return;
    }
    let rel = pathname.slice(state.base.length);
    if (rel.startsWith('api/')) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (state.mode === 'pages' && rel === 'index.html') {
      res.writeHead(308, { Location: `${state.base}${url.search}` }).end();
      return;
    }
    if (rel === '') rel = 'index.html';
    const dir = rel === 'cache-manifest.json' && state.manifestDir ? state.manifestDir : state.dir;
    let file = join(dir, rel);
    let fallback = false;
    if (!isFile(file)) {
      file = join(state.dir, 'index.html');
      fallback = true;
    }
    let body = readFileSync(file);
    if (rel === 'sw.js' && state.swSuffix) body = Buffer.concat([body, Buffer.from(`\n// ${state.swSuffix}\n`)]);
    const headers = {
      'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
      'Cache-Control': rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    };
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    if (range && !fallback) {
      const start = Number(range[1]);
      const end = range[2] ? Number(range[2]) : body.length - 1;
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${body.length}`, 'Accept-Ranges': 'bytes' });
      res.end(body.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, headers);
    res.end(body);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        origin: `http://127.0.0.1:${port}`,
        set: (patch) => Object.assign(state, patch),
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}
