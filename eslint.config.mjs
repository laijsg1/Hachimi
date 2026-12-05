import eslintComments from '@eslint-community/eslint-plugin-eslint-comments'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'
import { nestedWorktreeGlobs } from './tools/guards/nested-worktrees.mjs'
import hachimi from './tools/guards/eslint-plugin.mjs'
import { launcher, rootIgnores, sourceFiles, sqliteDirectories, testLauncher } from './tools/guards/policy.mjs'

const types = '**/*.{ts,tsx,mts,cts}'
const web = 'apps/web'
const product = web + '/src/product'

function evalBoundary(name, files, regex) {
  return {
    name,
    files,
    rules: { '@typescript-eslint/no-restricted-imports': ['error', { patterns: [{ regex, message: name }] }] },
  }
}

const evalProductImports = '(?:^@hachimi/server(?:/|$)|(?:^|/)apps/)'
const evalBoundaryRules = [
  evalBoundary('evals-contracts-pure', ['tools/evals/src/contracts/' + sourceFiles],
    evalProductImports + '|^(?:.*\\/)?(?:core|adapters)/'),
  evalBoundary('evals-core-no-product', ['tools/evals/src/core/' + sourceFiles],
    evalProductImports + '|^(?:.*\\/)?adapters/'),
  evalBoundary('product-no-evals', ['apps/' + sourceFiles, 'packages/' + sourceFiles],
    '^@hachimi/evals(?:/|$)|(?:^|/)tools/evals(?:/|$)'),
]

export default [
  { ignores: [...rootIgnores, ...await nestedWorktreeGlobs()] },
  {
    files: [sourceFiles],
    linterOptions: { reportUnusedDisableDirectives: 'error', reportUnusedInlineConfigs: 'error' },
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: {
      hachimi,
      '@typescript-eslint': tseslint.plugin,
      '@eslint-community/eslint-comments': eslintComments,
    },
    rules: {
      'eqeqeq': ['error', 'always', { null: 'ignore' }],
      'no-debugger': 'error',
      'no-unreachable': 'error',
      'hachimi/no-redline-directives': 'error',
      '@eslint-community/eslint-comments/require-description': ['error', {
        ignore: ['eslint-enable', 'eslint-env', 'exported', 'global', 'globals'],
      }],
    },
  },
  {
    files: [types],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/ban-ts-comment': ['error', {
        'ts-ignore': true,
        'ts-nocheck': true,
        'ts-expect-error': 'allow-with-description',
        minimumDescriptionLength: 1,
      }],
    },
  },
  {
    files: ['apps/*/src/**/*.{ts,tsx}', 'packages/*/src/**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: [
            'apps/web/src/product/probe.tsx',
            'apps/web/src/framework/probe.ts',
            'apps/web/src/probe.ts',
            'apps/server/src/acp/probe.ts',
            'apps/server/src/http/probe.ts',
            'apps/server/src/db/probe.ts',
            'apps/server/src/services/probe.ts',
            'apps/composio-broker/src/probe.ts',
            'apps/composio-broker/src/db/probe.ts',
            'packages/protocol/src/probe.ts',
          ],
          maximumDefaultProjectFileMatchCount_THIS_WILL_SLOW_DOWN_LINTING: 12,
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: true, ignoreIIFE: true }],
      'hachimi/no-spread-live-getters': 'error',
    },
  },
  {
    files: [web + '/src/**/*.{ts,tsx,js,jsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
  { files: [sourceFiles], ignores: [launcher, testLauncher], rules: { 'hachimi/no-spawn': 'error' } },
  { files: [sourceFiles], ignores: sqliteDirectories.map((directory) => directory + '/**'), rules: { 'hachimi/no-sqlite': 'error' } },
  {
    files: ['apps/composio-broker/src/db/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', { patterns: ['better-sqlite3', 'better-sqlite3/*', 'bun:sqlite'] }] },
  },
  {
    files: ['apps/server/src/**/*.ts'],
    rules: { 'hachimi/no-prompt-cache-breaker': 'error' },
  },
  {
    files: ['apps/server/src/db/**/*.ts', 'apps/composio-broker/src/db/**/*.ts'],
    rules: { 'hachimi/no-unordered-sql-returning': 'error' },
  },
  {
    files: ['apps/server/src/services/**/*.ts', 'apps/server/src/acp/**/*.ts'],
    rules: { 'hachimi/no-swallowed-cleanup-before-commit': 'error' },
  },
  {
    files: [web + '/' + sourceFiles],
    rules: { 'hachimi/no-web-server': 'error', 'hachimi/no-web-platform': 'error' },
  },
  {
    files: [product + '/' + sourceFiles],
    rules: {
      'hachimi/no-product-effect': 'error',
      'hachimi/no-product-transport': 'error',
      'hachimi/no-native-textarea-keyboard': 'error',
    },
  },
  {
    files: [
      '**/{test,tests,__tests__}/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
      '**/*.{test,spec}.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
    ],
    rules: { 'hachimi/no-fixed-wait': 'error' },
  },
  { files: ['tools/evals/src/' + sourceFiles], rules: { 'hachimi/no-holdout-detail-output': 'error' } },
  ...evalBoundaryRules,
]
