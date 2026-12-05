// Boot-time config for tock-mcp: the (testing-only) TOCK_WS_PORT override and
// the startup banner that reports the port actually in use.
import { readEnvVar, readIntEnv, readPortEnv, type EnvSource } from '@chrischall/mcp-utils';
import { FETCHPROXY_DEFAULT_PORT } from '@chrischall/mcp-utils/fetchproxy';

const PORT_ENV = 'TOCK_WS_PORT';

/**
 * Resolve the TOCK_WS_PORT override. Returns `undefined` (use the shared
 * fetchproxy port) when unset, or when set to something that is not an integer
 * in 1-65535 — in which case `warn` is told so the typo doesn't fail silently.
 */
export function resolveWsPort(
  env: EnvSource = process.env,
  warn: (msg: string) => void = (msg) => console.error(msg)
): number | undefined {
  const port = readIntEnv(PORT_ENV, { env, min: 1, max: 65_535 });
  if (port === undefined) {
    const raw = readEnvVar(PORT_ENV, { env });
    if (raw !== undefined) {
      warn(
        `[tock-mcp] ignoring ${PORT_ENV}=${JSON.stringify(raw)}: not an integer in 1-65535; ` +
          `using port ${effectivePort(undefined, env)}.`
      );
    }
  }
  return port;
}

/**
 * The port the bridge will actually bind: the TOCK_WS_PORT override, else
 * @fetchproxy/server's own `FETCHPROXY_WS_PORT ?? 37149` default.
 */
export function effectivePort(port: number | undefined, env: EnvSource = process.env): number {
  return port ?? readPortEnv('FETCHPROXY_WS_PORT', FETCHPROXY_DEFAULT_PORT, { env });
}

/** Startup banner, naming the port the bridge will actually bind. */
export function buildBanner(version: string, port: number | undefined, env: EnvSource = process.env): string {
  return (
    `[tock-mcp] v${version} — WebSocket bridge via @fetchproxy/server on 127.0.0.1:${effectivePort(port, env)}. ` +
    'Install ContextMint Bridge (see https://github.com/nullnet-app/contextmint-bridge/releases) ' +
    'and sign in at exploretock.com. First request prints a one-time pair code to ' +
    'approve in the extension. This project was developed and is maintained by AI.'
  );
}
