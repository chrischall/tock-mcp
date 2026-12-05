import { describe, it, expect, vi } from 'vitest';

// The bridge port must NOT be pinned when TOCK_WS_PORT is unset: an explicit
// 37149 outranks @fetchproxy/server's own `FETCHPROXY_WS_PORT ?? 37149`
// default and silently defeats the fleet-wide override.
const created: Array<Record<string, unknown>> = [];
vi.mock('@chrischall/mcp-utils/fetchproxy', async (orig) => {
  const real = await orig<typeof import('@chrischall/mcp-utils/fetchproxy')>();
  return {
    ...real,
    createFetchproxyTransport: (opts: Record<string, unknown>) => {
      created.push(opts);
      return real.createFetchproxyTransport(opts as never);
    },
  };
});

const { FetchproxyTransport } = await import('../src/transport-fetchproxy.js');

describe('FetchproxyTransport port', () => {
  it('leaves the port unset when none is given, so FETCHPROXY_WS_PORT still applies', () => {
    created.length = 0;
    new FetchproxyTransport({ version: '0.0.0' });
    expect(created[0]?.port).toBeUndefined();
  });

  it('forwards an explicit TOCK_WS_PORT override', () => {
    created.length = 0;
    new FetchproxyTransport({ port: 40000, version: '0.0.0' });
    expect(created[0]?.port).toBe(40000);
  });
});
