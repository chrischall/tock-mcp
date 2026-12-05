/**
 * Context-group hints, published on each tool as `_meta.mint` (the mcp-host
 * context-groups contract, held in `@chrischall/mcp-utils/mint`).
 *
 * Every tool here is in the `food` group. `subject` and `when` would name THIS
 * tool's own argument names, never values — and none is declared: a Tock
 * account is one person's, so there is no listable set of subjects, and the
 * reservations list takes no date range.
 */
import { mintMeta } from '@chrischall/mcp-utils/mint';

/** `_meta` for a Tock tool. */
export const foodMeta = mintMeta('food');
