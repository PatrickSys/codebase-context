import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { networkInterfaces } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';

const headers = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'mcp-protocol-version': '2025-03-26'
};
const initializeBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'http-test', version: '1' }
  }
});
const healthSchema = z.object({
  status: z.literal('ok'),
  sessions: z.number().int().nonnegative()
});
const hasIpv6Loopback = Object.values(networkInterfaces()).some((interfaces) =>
  interfaces?.some(({ address }) => address === '::1')
);

async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('HTTP fixture exceeded five seconds')), 5000);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type ObservedRequest = {
  method: string | undefined;
  path: string;
  session: string | string[] | undefined;
  done: Promise<void>;
};
type Fixture = {
  url: URL;
  observed: ObservedRequest[];
  dispatched: ReturnType<typeof vi.fn>;
  closed: ReturnType<typeof vi.fn>;
};

async function withHttpFixture(
  run: (fixture: Fixture) => Promise<void>,
  host: '127.0.0.1' | '::1' = '127.0.0.1'
) {
  const nativeRequest = globalThis.Request;
  const nativeResponse = globalThis.Response;
  const original = http.createServer;
  const listeners: http.Server[] = [];
  const observed: ObservedRequest[] = [];
  const dispatched = vi.fn();
  const closed = vi.fn();
  // Preserve createServer's receiver and arguments; observe actual handler completion.
  const observer = vi.spyOn(http, 'createServer').mockImplementation(function (
    this: typeof http,
    ...args: Parameters<typeof http.createServer>
  ) {
    const listener: http.Server = Reflect.apply(original, this, args);
    listeners.push(listener);
    const actual = listener.rawListeners('request');
    expect(actual).toHaveLength(1);
    listener.removeAllListeners('request');
    listener.on('request', function (this: http.Server, req, res) {
      let complete = () => {};
      let fail = (_error: unknown) => {};
      const done = new Promise<void>((resolve, reject) => {
        complete = resolve;
        fail = reject;
      });
      void done.catch(() => {});
      observed.push({
        method: req.method,
        path: new URL(req.url ?? '/', 'http://fixture').pathname,
        session: req.headers['mcp-session-id'],
        done
      });
      try {
        const result: unknown = Reflect.apply(actual[0], this, [req, res]);
        void Promise.resolve(result).then(complete, fail);
        return result;
      } catch (error) {
        fail(error);
        throw error;
      }
    });
    return listener;
  });
  syncBuiltinESMExports();
  let handle:
    | Awaited<ReturnType<typeof import('../src/server/http.js').startHttpServer>>
    | undefined;
  try {
    // Deliberate import timing is essential for the Vitest/built-in ESM seam.
    const { startHttpServer } = await import('../src/server/http.js');
    handle = await within(
      startHttpServer({
        name: 'http-test',
        version: '1',
        host,
        port: 0,
        maxRequestBodySize: 512,
        registerHandlers(server) {
          server.onclose = closed;
          server.setRequestHandler(ListToolsRequestSchema, () => ({
            tools: [
              {
                name: 'echo',
                description: 'Harmless HTTP fixture',
                inputSchema: { type: 'object' }
              }
            ]
          }));
          server.setRequestHandler(CallToolRequestSchema, () => {
            dispatched();
            return { content: [{ type: 'text', text: 'ok' }] };
          });
        }
      })
    );
    expect(listeners).toHaveLength(1);
    const address = listeners[0].address();
    if (!address || typeof address === 'string') throw new Error('No observed ephemeral address');
    expect(address.address).toBe(host);
    expect(address.port).toBeGreaterThan(0);
    const urlHost = host === '::1' ? '[::1]' : host;
    await run({
      url: new URL(`http://${urlHost}:${address.port}/mcp`),
      observed,
      dispatched,
      closed
    });
    expect(observed.length).toBeGreaterThan(0);
  } finally {
    try {
      if (handle) await within(handle.close());
    } finally {
      try {
        for (const listener of listeners) {
          listener.closeAllConnections();
          if (listener.listening)
            await within(
              new Promise<void>((resolve, reject) => {
                listener.close((error) => (error ? reject(error) : resolve()));
              })
            );
          expect(listener.listening).toBe(false);
        }
        await within(Promise.all(observed.map((entry) => entry.done)));
      } finally {
        observer.mockRestore();
        syncBuiltinESMExports();
        expect(http.createServer).toBe(original);
        expect(globalThis.Request).toBe(nativeRequest);
        expect(globalThis.Response).toBe(nativeResponse);
      }
    }
  }
}

async function request(
  url: URL,
  options: {
    path?: string;
    method?: string;
    body?: string;
    session?: string;
    chunked?: boolean;
  } = {}
) {
  let response: http.IncomingMessage | undefined;
  let outgoing: http.ClientRequest | undefined;
  try {
    return await within(
      new Promise<{
        status: number | undefined;
        body: string;
        session: string | string[] | undefined;
      }>((resolve, reject) => {
        const body = options.body;
        outgoing = http.request(
          new URL(options.path ?? '/mcp', url),
          {
            method: options.method ?? 'POST',
            agent: false,
            headers: {
              ...headers,
              ...(options.session ? { 'mcp-session-id': options.session } : {}),
              ...(body !== undefined && !options.chunked
                ? { 'content-length': String(Buffer.byteLength(body)) }
                : {})
            }
          },
          (incoming) => {
            response = incoming;
            let text = '';
            incoming.setEncoding('utf8');
            incoming.on('data', (chunk: string) => {
              text += chunk;
            });
            incoming.on('error', reject);
            incoming.on('end', () =>
              resolve({
                status: incoming.statusCode,
                body: text,
                session: incoming.headers['mcp-session-id']
              })
            );
          }
        );
        outgoing.on('error', reject);
        // Finite chunks, no sleeps or retry loop.
        if (options.chunked && body !== undefined) {
          outgoing.write(body.slice(0, 256));
          outgoing.end(body.slice(256));
        } else outgoing.end(body);
      })
    );
  } finally {
    response?.destroy();
    outgoing?.destroy();
  }
}

async function sessions(url: URL) {
  const result = await request(url, { path: '/', method: 'GET' });
  expect(result.status).toBe(200);
  return healthSchema.parse(JSON.parse(result.body)).sessions;
}

describe.sequential('real CBC HTTP adapter compatibility', () => {
  it.skipIf(!hasIpv6Loopback)('initializes MCP over an IPv6 loopback bind', async () => {
    await withHttpFixture(async ({ url }) => {
      expect(await sessions(url)).toBe(0);
      const init = await request(url, { body: initializeBody });
      expect(init.status).toBe(200);
      expect(typeof init.session).toBe('string');
      expect(await sessions(url)).toBe(1);
    }, '::1');
  });

  for (const chunked of [false, true]) {
    it.each([511, 512, 513])(
      'handles %i-byte initialization with chunked=' + chunked,
      async (size) => {
        await withHttpFixture(async ({ url, dispatched, closed }) => {
          const result = await request(url, { body: initializeBody.padEnd(size, ' '), chunked });
          expect(result.status).toBe(size <= 512 ? 200 : 413);
          expect(dispatched).not.toHaveBeenCalled();
          expect(await sessions(url)).toBe(size <= 512 ? 1 : 0);
          if (size <= 512) expect(typeof result.session).toBe('string');
          else {
            expect(result.session).toBeUndefined();
            expect(result.body).toContain('Payload Too Large');
            expect(closed).toHaveBeenCalledOnce();
          }
        });
      }
    );
  }

  it('cleans malformed initialization and retains valid traffic after unserved encoded routes', async () => {
    await withHttpFixture(async ({ url, closed }) => {
      const invalid = await request(url, { body: '{invalid' });
      expect(invalid.status).toBe(400);
      expect(invalid.session).toBeUndefined();
      expect(await sessions(url)).toBe(0);
      expect(closed).toHaveBeenCalledOnce();
      for (const path of ['/unserved/%5cfixture', '/unserved/%2525fixture']) {
        const result = await request(url, { path, method: 'GET' });
        expect(result.status).toBe(404);
        expect(JSON.parse(result.body)).toEqual({ error: 'Not found' });
      }
      const valid = await request(url, { body: initializeBody });
      expect(valid.status).toBe(200);
      expect(typeof valid.session).toBe('string');
      expect(await sessions(url)).toBe(1);
    });
  });

  it('initializes, lists/calls, cancels SSE before replacement, and deletes the session', async () => {
    await withHttpFixture(async ({ url, observed, dispatched }) => {
      const errors: Error[] = [];
      let backgroundCancelled = false;
      let gets = 0;
      let establishedResolve = (_session: string | null) => {};
      let establishedReject = (_error: unknown) => {};
      const established = new Promise<string | null>((resolve, reject) => {
        establishedResolve = resolve;
        establishedReject = reject;
      });
      void established.catch(() => {});
      const observeFetch: FetchLike = async (input, init) => {
        const background = (init?.method ?? 'GET').toUpperCase() === 'GET';
        try {
          const response = await within(fetch(input, init));
          if (background) {
            gets++;
            expect(gets).toBe(1);
            expect(response.status).toBe(200);
            expect(response.headers.get('content-type')).toMatch(/text\/event-stream/);
            establishedResolve(new Headers(init?.headers).get('mcp-session-id'));
          }
          return response;
        } catch (error) {
          if (background) establishedReject(error);
          throw error;
        }
      };
      const transport = new StreamableHTTPClientTransport(url, {
        fetch: observeFetch,
        reconnectionOptions: {
          maxRetries: 0,
          initialReconnectionDelay: 1000,
          maxReconnectionDelay: 1000,
          reconnectionDelayGrowFactor: 1
        }
      });
      const client = new Client({ name: 'http-test', version: '1' });
      client.onerror = (error) => {
        const expectedCancellation =
          backgroundCancelled &&
          error.name === 'Error' &&
          [
            'SSE stream disconnected: AbortError: This operation was aborted',
            'SSE stream disconnected: AbortError: The operation was aborted.'
          ].includes(error.message);
        if (!expectedCancellation) errors.push(error);
      };
      const controller = new AbortController();
      let stream: Response | undefined;
      try {
        expect(await sessions(url)).toBe(0);
        await within(client.connect(transport));
        const session = transport.sessionId;
        if (!session) throw new Error('SDK initialization returned no session');
        expect((await within(client.listTools())).tools.map((tool) => tool.name)).toEqual(['echo']);
        expect(await within(client.callTool({ name: 'echo', arguments: {} }))).toMatchObject({
          content: [{ type: 'text', text: 'ok' }]
        });
        expect(dispatched).toHaveBeenCalledOnce();
        expect(await within(established)).toBe(session);
        const background = observed.filter(
          (entry) => entry.method === 'GET' && entry.path === '/mcp' && entry.session === session
        );
        expect(background).toHaveLength(1);
        backgroundCancelled = true;
        await within(transport.close());
        await within(background[0].done);

        stream = await within(
          fetch(url, {
            headers: { ...headers, 'mcp-session-id': session },
            signal: controller.signal
          })
        );
        expect(stream.status).toBe(200);
        expect(stream.headers.get('content-type')).toMatch(/text\/event-stream/);
        const replacement = observed.filter(
          (entry) => entry.method === 'GET' && entry.path === '/mcp' && entry.session === session
        );
        expect(replacement).toHaveLength(2);
        if (!stream.body) throw new Error('No SSE response body');
        await within(stream.body.cancel());
        controller.abort();
        await within(replacement[1].done);
        expect(await sessions(url)).toBe(1);
        expect((await request(url, { method: 'DELETE', session })).status).toBe(200);
        expect(await sessions(url)).toBe(0);
        expect(
          (
            await request(url, {
              session,
              body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' })
            })
          ).status
        ).toBe(404);
        expect(gets).toBe(1);
        expect(errors).toEqual([]);
      } finally {
        controller.abort();
        try {
          if (stream?.body && !stream.body.locked) await within(stream.body.cancel());
        } finally {
          try {
            await within(client.close());
          } finally {
            await within(transport.close());
          }
        }
      }
    });
  });
});
