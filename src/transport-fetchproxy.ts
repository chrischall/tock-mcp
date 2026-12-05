// Adapter that lets @fetchproxy/server's FetchproxyServer satisfy
// tock-mcp's TockTransport interface.
//
// mcp-utils' createFetchproxyTransport owns the FetchproxyServer
// construction + start/close lifecycle (the boilerplate ~12 sibling MCPs
// share). We keep the Tock-specific fetch() mapping (relative path → www
// subdomain → {status, body, url}) here since it's domain-specific.
//
// The fetchproxy fleet all binds the SAME concentrator port
// (FETCHPROXY_DEFAULT_PORT, 37149): the browser extension dials that one port
// and servers host/peer-elect on it. The port is left UNSET unless
// TOCK_WS_PORT overrides it, so @fetchproxy/server applies its own
// `FETCHPROXY_WS_PORT ?? 37149` default.
import {
  createFetchproxyTransport,
  type FetchproxyTransport as FetchproxyTransportAdapter,
} from '@chrischall/mcp-utils/fetchproxy';
import type { FetchInit, FetchResult, TockTransport } from './transport.js';

export interface FetchproxyTransportOptions {
  /** TOCK_WS_PORT override, for local testing only. Unset → the shared
   *  fetchproxy port (`FETCHPROXY_WS_PORT ?? 37149`). */
  port?: number;
  /** MCP server name announced to the extension. Defaults to 'tock-mcp'. */
  server?: string;
  /** MCP server version. Should match package.json + the banner in index.ts. */
  version: string;
}

export class FetchproxyTransport implements TockTransport {
  /** The mcp-utils adapter over @fetchproxy/server — exposes runProbe/status
   *  used by the healthcheck tool. */
  readonly bridge: FetchproxyTransportAdapter;
  private readonly inner: FetchproxyTransportAdapter;

  constructor(opts: FetchproxyTransportOptions) {
    this.inner = createFetchproxyTransport({
      port: opts.port,
      serverName: opts.server ?? 'tock-mcp',
      version: opts.version,
      // Subdomains of exploretock.com (www.exploretock.com) match the
      // declared root automatically.
      domains: ['exploretock.com'],
      defaultSubdomain: 'www',
    });
    this.bridge = this.inner;
  }

  start(): Promise<void> {
    return this.inner.start();
  }

  close(): Promise<void> {
    return this.inner.close();
  }

  fetch(init: FetchInit): Promise<FetchResult> {
    // The adapter's fetch() round-trips through server.request on the
    // `defaultSubdomain` (www). It throws FetchproxyBridgeDownError on
    // persistent SW eviction (after the server's one-shot lazy-revive retry)
    // and FetchproxyTimeoutError on the per-request timeout — both subclasses
    // of FetchproxyProtocolError, so a caller catching the parent still matches.
    return this.inner.fetch(init);
  }
}
