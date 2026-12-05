import { defineFleetConfig } from '@chrischall/mcp-utils/test/vitest';

// The fleet preset: vitest's default excludes plus Claude Code's agent
// worktrees (.claude/**). This repo sets no coverage thresholds.
export default defineFleetConfig({
  test: { coverage: { provider: 'v8', reporter: ['text', 'html'] } },
});
