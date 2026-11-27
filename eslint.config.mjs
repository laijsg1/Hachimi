import eslintComments from '@eslint-community/eslint-plugin-eslint-comments'
import tseslint from 'typescript-eslint'
import hachimi from './tools/guards/eslint-plugin.mjs'
import { launcher, rootIgnores, sourceFiles, sqliteDirectories, testLauncher } from './tools/guards/policy.mjs'

const types = '**/*.{ts,tsx,mts,cts}'
const web = 'apps/web'
const product = web + '/src/product'

export default [
  { ignores: rootIgnores },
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
      'no-debugger': 'error',
      'hachimi/no-comments': 'error',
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
  { files: [sourceFiles], ignores: [launcher, testLauncher], rules: { 'hachimi/no-spawn': 'error' } },
  { files: [sourceFiles], ignores: sqliteDirectories.map((directory) => directory + '/**'), rules: { 'hachimi/no-sqlite': 'error' } },
  {
    files: ['apps/composio-broker/src/db/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', { patterns: ['better-sqlite3', 'better-sqlite3/*', 'bun:sqlite'] }] },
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
]
