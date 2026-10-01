// Dev stub of the relay service: echoes messages, checks the bearer token.
import { createServer } from 'node:http';

const server = createServer((req, res) => {
  if (req.headers.authorization !== 'Bearer dev') {
    res.writeHead(401).end('{"error":"unauthorized"}');
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(body || '{}'));
});
server.listen(7411, '127.0.0.1', () => console.log('relay stub on 127.0.0.1:7411'));
