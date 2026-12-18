import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  annotationProblems,
  checkManifestRoster,
  checkPackaging,
  checkReleaseFiles,
  expectCanonicalReadContract,
  expectMintHintContract,
  listBundleTools,
  mintHintReport,
  type ListedTool,
} from '@chrischall/mcp-utils/test';

/**
 * The fleet contracts, read off the WIRE (tools/list from the real built
 * bundle) so the healthcheck registered in src/index.ts is covered too:
 * annotations, `_meta.mint` hints, the manifest roster, and the publish-time
 * packaging / release-file invariants.
 */
const ROOT = join(import.meta.dirname, '..');

let tools: ListedTool[] = [];
beforeAll(async () => {
  tools = await listBundleTools({ root: ROOT, env: { TOCK_WS_PORT: '37198' } });
}, 120_000);

describe('tool annotations', () => {
  it('meets the fleet annotation rules', () => {
    expect(annotationProblems(tools)).toEqual([]);
  });

  it('is entirely read-only and open-world (every call rides the bridge to exploretock.com)', () => {
    // Writes are deliberately not shippable (CLAUDE.md), so a write appearing
    // here is a design change that needs its own annotation decision.
    expect(tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name)).toEqual([]);
    expect(tools.filter((t) => t.annotations?.openWorldHint !== true).map((t) => t.name)).toEqual([]);
  });
});

/** The intent every tool declares — this table is the decision; the kit checks the rules. */
const EXPECTED_BY_INTENT: Record<string, string[]> = {
  lookup: [
    'tock_get_availability',
    'tock_get_profile',
    'tock_get_restaurant',
    'tock_list_metros',
    'tock_search_restaurants',
    'tock_verify_reservation',
  ],
  'whats-on': ['tock_list_reservations'],
};

describe('_meta.mint hints', () => {
  it('meets the mcp-host context-groups contract, all in the food group', () => {
    expectMintHintContract(tools, { prefix: 'tock', domain: 'food' });
  });

  it('declares the intent table', () => {
    const byIntent = mintHintReport(tools, { prefix: 'tock' }).byIntent;
    const sorted = Object.fromEntries(Object.entries(byIntent).map(([k, v]) => [k, [...v].sort()]));
    expect(sorted).toEqual(EXPECTED_BY_INTENT);
  });

  it('leaves the healthcheck out of every group', () => {
    expect(tools.find((t) => t.name === 'tock_healthcheck')?._meta?.mint).toBeUndefined();
  });

  it('marks exactly one canonical read: the reservations list for whats-on, with a date range and no subject', () => {
    const canonical = tools.filter((t) => (t._meta?.mint as { canonical?: true } | undefined)?.canonical);
    expect(canonical.map((t) => t.name)).toEqual(['tock_list_reservations']);
    expect(canonical[0]._meta?.mint).toEqual({
      domain: 'food',
      intent: 'whats-on',
      canonical: true,
      when: { start: 'start', end: 'end' },
      aliases: ['reservations', 'dinner reservations', 'bookings', 'dinner plans', 'where are we eating'],
    });
    const view = canonical[0].inputSchema?.properties?.view as { enum?: string[] } | undefined;
    expect(view?.enum).toContain('brief');
  });

  it('records a decision for every canonical read: reservations are dated, so the list is ranged', () => {
    expectCanonicalReadContract(tools, { tock_list_reservations: 'ranged' });
  });
});

describe('packaging', () => {
  it('manifest.json tools[] names exactly the served tools', () => {
    expect(checkManifestRoster({ root: ROOT, registered: tools })).toEqual([]);
  });

  it('passes the publish-time packaging checks', () => {
    expect(checkPackaging({ root: ROOT })).toEqual([]);
  });

  it('registers every version-bearing file with release-please', () => {
    expect(checkReleaseFiles({ root: ROOT, versionFiles: ['src/version.ts'] })).toEqual([]);
  });
});

describe('declared env', () => {
  // TOCK_WS_PORT and FETCHPROXY_WS_PORT are read by src/config.ts (the
  // latter for the port the banner names); FETCHPROXY_WS_HOST and
  // FETCHPROXY_IDENTITY_DIR by the bundled @fetchproxy/server, because tock
  // never passes `host` / `identityDir`. All four are optional.
  const KEYS = ['TOCK_WS_PORT', 'FETCHPROXY_WS_PORT', 'FETCHPROXY_WS_HOST', 'FETCHPROXY_IDENTITY_DIR'];

  it('wires each optional key through manifest.json user_config', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8')) as {
      server: { mcp_config: { env?: Record<string, string> } };
      user_config?: Record<string, { required?: boolean }>;
    };
    const env = manifest.server.mcp_config.env ?? {};
    expect(Object.keys(env).sort()).toEqual([...KEYS].sort());
    for (const k of KEYS) {
      const ref = /^\$\{user_config\.([^}]+)\}$/.exec(env[k])?.[1];
      expect(ref, k).toBeDefined();
      expect(manifest.user_config?.[ref!]?.required, k).toBe(false);
    }
  });

  it('declares each key as optional in server.json', () => {
    const server = JSON.parse(readFileSync(join(ROOT, 'server.json'), 'utf8')) as {
      packages: { environmentVariables?: { name: string; isRequired?: boolean }[] }[];
    };
    const vars = server.packages[0].environmentVariables ?? [];
    expect(vars.map((v) => v.name).sort()).toEqual([...KEYS].sort());
    expect(vars.filter((v) => v.isRequired !== false).map((v) => v.name)).toEqual([]);
  });
});
