import { configDefaults, defineConfig } from 'vitest/config'
import { nestedWorktreeGlobs } from './tools/guards/nested-worktrees.mjs'

export default defineConfig(async () => ({
  test: { exclude: [...configDefaults.exclude, ...await nestedWorktreeGlobs()] },
}))
