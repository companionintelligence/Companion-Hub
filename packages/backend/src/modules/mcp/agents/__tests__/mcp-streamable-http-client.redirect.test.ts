import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, onTestFinished } from 'vitest';
import { McpStreamableHttpClient } from '../mcp-streamable-http-client';

async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

// The Hub checks the address it connects to, and a redirect would lead it past that check. The MCP
// library is what refuses, so an upgrade that stops refusing fails here.
it('does not follow a redirect to another server, with or without the token', async () => {
  const reached: http.IncomingHttpHeaders[] = [];
  const other = await serve((req, res) => {
    reached.push(req.headers);
    res.writeHead(200).end();
  });
  let asked = 0;
  const own = await serve((_req, res) => {
    asked++;
    res.writeHead(307, { location: `${other}/mcp` }).end();
  });

  await expect(new McpStreamableHttpClient().connect({ url: `${own}/mcp`, headers: { Authorization: 'Bearer secret' } })).rejects.toThrow();

  expect(asked).toBeGreaterThan(0);
  expect(reached).toEqual([]);
});
