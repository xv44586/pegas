import { readFile, realpath } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';

const HOST = '127.0.0.1';
const contentTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
]);

export async function startRendererServer(webDir: string, preferredPort = 0): Promise<{ server: Server; url: string }> {
  const root = await realpath(webDir);
  await readFile(resolve(root, 'index.html'));

  let hostHeader = '';
  const server = createServer((req, res) => {
    if (req.headers.host !== hostHeader) {
      res.writeHead(421).end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' }).end();
      return;
    }

    void (async () => {
      try {
        const pathname = decodeURIComponent(new URL(req.url ?? '/', `http://${hostHeader}`).pathname);
        const file = await realpath(resolve(root, pathname === '/' ? 'index.html' : '.' + pathname));
        const rel = relative(root, file);
        if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
          res.writeHead(404).end();
          return;
        }
        const body = await readFile(file);
        res.writeHead(200, {
          'content-type': contentTypes.get(extname(file)) ?? 'application/octet-stream',
          'content-length': body.byteLength,
          'x-content-type-options': 'nosniff',
        }).end(req.method === 'HEAD' ? undefined : body);
      } catch {
        res.writeHead(404).end();
      }
    })();
  });

  const listen = (port: number) => new Promise<number>((accept, reject) => {
    const ready = () => {
      server.off('error', fail);
      const addr = server.address();
      if (addr && typeof addr !== 'string') accept(addr.port);
      else reject(new Error('Failed to bind desktop renderer.'));
    };
    const fail = (err: Error) => {
      server.off('listening', ready);
      reject(err);
    };
    server.once('error', fail);
    server.once('listening', ready);
    server.listen(port, HOST);
  });
  const port = await listen(preferredPort).catch((err: NodeJS.ErrnoException) => {
    if (preferredPort && err.code === 'EADDRINUSE') return listen(0);
    throw err;
  });
  hostHeader = `${HOST}:${port}`;
  return { server, url: `http://${hostHeader}/` };
}
