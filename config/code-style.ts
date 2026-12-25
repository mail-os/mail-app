import type { LintConfig } from '@stacksjs/types'
import type { PickierOptions } from 'pickier'

const config: PickierOptions & LintConfig = {
  format: {
    extensions: ['ts', 'js', 'stx', 'json', 'yaml', 'md'],
    indent: 2,
    quotes: 'single',
    semi: false,
  },

  rules: {
    noDebugger: 'error',
    noConsole: 'off',
  },

  pluginRules: {
    // Disable regexp rules that cause false positives on route definitions
    'regexp/no-unused-capturing-group': 'off',
    'regexp/no-super-linear-backtracking': 'off',
    'regexp/optimal-quantifier-concatenation': 'off',
    // Disable style rules that conflict with common patterns or generated code
    'style/brace-style': 'off',
    'style/max-statements-per-line': 'off',
    'style/quotes': 'off',
    'indent': 'off',
    'quotes': 'off',
    // TypeScript rules
    'ts/no-top-level-await': 'off',
    // Console is intentional in CLI and operational scripts
    'no-console': 'off',
    // Markdown rules — docs are authored prose, not code
    'markdown/heading-increment': 'off',
    'markdown/no-empty-links': 'off',
    'markdown/link-image-style': 'off',
    'markdown/single-title': 'off',
    'markdown/no-multiple-blanks': 'off',
    'markdown/no-reversed-links': 'off',
    'markdown/no-emphasis-as-heading': 'off',
    'markdown/fenced-code-language': 'off',
    'markdown/descriptive-link-text': 'off',
    'markdown/table-column-count': 'off',
    'markdown/no-duplicate-heading': 'off',
    'markdown/heading-style': 'off',
    'markdown/blanks-around-headings': 'off',
    'markdown/no-bare-urls': 'off',
    'markdown/reference-links-images': 'off',
    'markdown/link-image-reference-definitions': 'off',
    'markdown/code-fence-style': 'off',
    'markdown/blanks-around-fences': 'off',
    'markdown/blanks-around-lists': 'off',
    'markdown/blanks-around-tables': 'off',
    'markdown/ul-style': 'off',
    'markdown/ul-indent': 'off',
    'markdown/ol-prefix': 'off',
    'markdown/list-indent': 'off',
    // publint rules — workspace packages build dist/ on demand
    'publint/file-does-not-exist': 'off',
    'publint/exports-types-should-be-first': 'off',
    'publint/use-type': 'off',
    'publint/has-module-but-no-exports': 'off',
    'publint/exports-missing-root-entrypoint': 'off',
    'publint/file-invalid-format': 'off',
    'publint/bin-file-not-executable': 'off',
    'publint/module-should-be-esm': 'off',
    // Preserve readable string concatenation where appropriate
    'general/prefer-template': 'off',
    'pickier/prefer-template': 'off',
    'shell/no-eval': 'off',
    // Model-driven migrations — define schemas in ./app/models and generate via buddy
    'pickier/no-handrolled-migrations': ['error', { allowDataMigrations: true }],
  },

  ignores: [
    '**/fixtures/**',
    '**/coverage/**',
    '**/temp/**',
    // Build caches and vendored deps — never user-editable source
    '**/cache/**',
    '**/storage/framework/cache/**',
    '**/storage/framework/auto-imports/**',
    '**/storage/framework/frontend-dist/**',
    '**/storage/framework/desktop/**',
    '**/storage/framework/mobile/**',
    '**/storage/framework/server/storage/**',
    '**/.bunpress/**',
    '**/docs/deps/**',
    // Generated scaffolds copied into pantry — out of project control
    '**/pantry/**',
  ],

  stx: {
    // The shared web layout supplies the document shell for its pages.
    doctypeExempt: ['resources/views/layouts/default.stx'],
    baselines: {
      'comment-landmine': 0,
      'dist-component-error': 0,
      'dist-layout-published': 0,
      'dist-path-leak': 0,
      'doctype-no-nolayout': 0,
      'script-tag-balance': 0,
      'strict-lint': 0,
      'unmanaged-timer': 0,
      'style-block': 0,
      'dom-guard': 0,
      'inline-style-attr': 0,
      'plain-internal-anchor': 0,
      'stx-config-keys': 0,
    },
  },
}

export default config
