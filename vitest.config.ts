import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Agent worktrees hold full copies of this repository, each with its own tests.
    exclude: [...configDefaults.exclude, '.claude/worktrees/**'],
  },
});
