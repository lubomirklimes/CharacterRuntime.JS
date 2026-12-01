// Serves the production build of CharacterPlayer.Web (samples/CharacterPlayer.Web/dist) as a plain static site below a subdirectory,
// the way a static host such as GitHub Pages would: http://127.0.0.1:4174/apps/character-player/. No development server is involved.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../dist/', import.meta.url));
const port = Number(process.env.PORT ?? 4174);
const prefix = '/apps/character-player/';
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

createServer(async (request, response) => {
  const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
  if (pathname === '/' || pathname === prefix.slice(0, -1)) {
    response.writeHead(302, { location: prefix }).end();
    return;
  }
  if (!pathname.startsWith(prefix)) {
    response.writeHead(404).end();
    return;
  }
  const relative = normalize(pathname.slice(prefix.length) || 'index.html');
  const file = join(root, relative.endsWith(sep) || relative === '.' ? join(relative, 'index.html') : relative);
  if (!file.startsWith(root)) {
    response.writeHead(403).end();
    return;
  }
  try {
    const body = await readFile(file);
    response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(body);
  } catch {
    response.writeHead(404).end();
  }
}).listen(port, '127.0.0.1', () => console.log(`CharacterPlayer.Web (production build) at http://127.0.0.1:${port}${prefix}`));
