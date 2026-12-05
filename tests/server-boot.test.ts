import { join } from 'node:path';
import { defineServerBootSuite } from '@chrischall/mcp-utils/test';

// End-to-end boot guard: the npm bin boots with node_modules, and the .mcpb
// bundle boots alone WITHOUT them; both must answer tools/list. A non-default
// TOCK_WS_PORT keeps it off a real 37149 bridge (the bind is lazy anyway).
defineServerBootSuite({
  root: join(import.meta.dirname, '..'),
  // A floor, not the exact count: a PR is CI-tested merged with main.
  minTools: 6,
  mustInclude: ['tock_healthcheck', 'tock_search_restaurants'],
  env: { TOCK_WS_PORT: '37199' },
});
