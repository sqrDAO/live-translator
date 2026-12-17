// @ts-check
import js from '@eslint/js'
import { builtinModules } from 'node:module'
import tseslint from 'typescript-eslint'

// The README's boundary rules (issue #28), enforced here rather than in review.

/**
 * Each boundary is a `{ regex, message }` pattern. The same list feeds both
 * `no-restricted-imports` (static imports and re-exports) and the local
 * `boundaries/no-restricted-dynamic-imports` rule (literal `import('…')`), so a
 * lazy import cannot slip past a boundary that a static one would hit.
 * @typedef {{ regex: string, message: string }} Boundary
 */

/** Node built-ins, bare (`crypto`, `fs/promises`) and prefixed (`node:crypto`). */
const builtinNames = builtinModules.filter((name) => !name.startsWith('_') && !name.startsWith('node:'))
/** @type {Boundary} */
const nodeBuiltins = {
  regex: `^(node:|(${builtinNames.join('|')})(/|$))`,
  message: 'Node built-ins are allowed only in `src/server/**` (the Node-only `./server` entry); the engine must stay browser-safe.',
}

/** @type {Boundary} `src/**` never imports a host: the serverless functions or the example app. */
const hostImports = {
  regex: '^(\\.\\./)+(api|examples)(/|$)',
  message: 'The engine asserts nothing about storage, identity or the surface: `src/**` must not import `api/**` or `examples/**`.',
}

/** @type {Boundary} The browser engine never reaches into the Node-only `./server` entry. */
const serverImports = {
  regex: '^(\\.{1,2}/(.*/)?server(/|\\.js$|$)|@sqrdao/live-translate/server(/|$))',
  message: '`src/server/**` is the Node-only `./server` entry; the browser engine must not import it.',
}

/** @type {Boundary} A browser host talks to the package by name, never to its source or the Node-only API. */
const hostReachIn = {
  regex: '^(\\.\\./){2,}(src|api)(/|$)',
  message:
    'The example host imports the package by name (`@sqrdao/live-translate`), not `src/**`; `api/**` is Node-only (`api/_auth.ts` pulls `node:crypto`).',
}

/**
 * @type {Boundary} The `./server` entry (token minting) is Node-only. The host's
 * TypeScript paths and Vite alias both resolve it to `src/server/index.ts`, so
 * only this rule keeps it out of the browser bundle.
 */
const hostServerEntry = {
  regex: '^@sqrdao/live-translate/server(/|$)',
  message: '`@sqrdao/live-translate/server` is Node-only (it mints session tokens with the API key); browser code must not import it.',
}

/**
 * `no-restricted-imports` sees only static `import` / `export … from`. This
 * applies the same patterns to `import()` whose source is a string literal
 * or a template literal without expressions.
 * @type {import('eslint').Rule.RuleModule}
 */
const noRestrictedDynamicImports = {
  meta: {
    type: 'problem',
    docs: { description: 'Apply `no-restricted-imports` regex patterns to literal dynamic `import()` sources.' },
    schema: [
      {
        type: 'object',
        properties: {
          patterns: {
            type: 'array',
            items: {
              type: 'object',
              properties: { regex: { type: 'string' }, message: { type: 'string' }, caseSensitive: { type: 'boolean' } },
              required: ['regex'],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      restricted: "'{{source}}' import is restricted from being used by a pattern. {{message}}",
    },
  },
  create(context) {
    /** @type {{ patterns?: Array<{ regex: string, message?: string, caseSensitive?: boolean }> }} */
    const options = context.options[0] ?? {}
    // Same flags as `no-restricted-imports`: case-insensitive unless asked.
    const matchers = (options.patterns ?? []).map(({ regex, message, caseSensitive }) => ({
      re: new RegExp(regex, caseSensitive ? 'u' : 'iu'),
      message: message ?? '',
    }))
    return {
      ImportExpression(node) {
        const { source } = node
        /** @type {string | undefined} */
        let specifier
        if (source.type === 'Literal' && typeof source.value === 'string') specifier = source.value
        else if (source.type === 'TemplateLiteral' && source.expressions.length === 0) specifier = source.quasis[0]?.value.cooked ?? undefined
        if (specifier === undefined) return
        for (const { re, message } of matchers) {
          if (re.test(specifier)) {
            context.report({ node: source, messageId: 'restricted', data: { source: specifier, message } })
            return
          }
        }
      },
    }
  },
}

/**
 * Both import rules for one scope, from one list of boundaries. Config objects
 * replace (not merge) a rule's options, so each scope lists every boundary it keeps.
 * @param {Boundary[]} patterns
 */
const importBoundaries = (patterns) => ({
  'no-restricted-imports': ['error', { patterns }],
  'boundaries/no-restricted-dynamic-imports': ['error', { patterns }],
})

const envMessage = 'The engine never sees an API key and reads no env vars: the host passes configuration in.'
/** `process`, `globalThis.process` (or `window.process`, …) and `import.meta`, as an AST attribute prefix. */
const envSources = (/** @type {string} */ path) =>
  `[${path}.name='process'], [${path}.property.name='process'], [${path}.type='MetaProperty']`
const envKey = (/** @type {string} */ path) => `:matches([${path}.name='env'], [${path}.value='env'])`

/**
 * `process.env` / `import.meta.env`, dotted (`.env`) or bracketed (`['env']`),
 * and destructured (`const { env } = process`, `({ env } = import.meta)`,
 * `function f({ env } = process)`).
 */
const envReads = [
  {
    selector: `MemberExpression:matches(${envSources('object')})${envKey('property')}`,
    message: envMessage,
  },
  {
    selector: `:matches(VariableDeclarator:matches(${envSources('init')}), AssignmentExpression:matches(${envSources('right')}), AssignmentPattern:matches(${envSources('right')})) > ObjectPattern > Property${envKey('key')}`,
    message: envMessage,
  },
]

export default tseslint.config(
  { ignores: ['dist/**', '.vercel/**', 'node_modules/**', 'examples/**/dist/**', 'examples/**/node_modules/**', '**/._*'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // The tombstone service worker runs in a ServiceWorkerGlobalScope, which
    // shares none of its globals with the browser or Node configs above.
    files: ['examples/memory-host/public/sw.js'],
    languageOptions: {
      globals: { self: 'readonly', caches: 'readonly', clients: 'readonly' },
    },
  },
  {
    // Repo tooling, run by Node.
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      globals: { process: 'readonly', console: 'readonly', URL: 'readonly' },
    },
  },
  {
    rules: {
      // The engine reads optional protocol fields defensively; `_`-prefixed
      // names are the conventional "deliberately unused".
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
  {
    plugins: { boundaries: { rules: { 'no-restricted-dynamic-imports': noRestrictedDynamicImports } } },
  },
  {
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...envReads],
      ...importBoundaries([hostImports]),
    },
  },
  {
    // Everything but the Node-only `./server` entry ships to the browser.
    files: ['src/**/*.ts'],
    ignores: ['src/server/**'],
    rules: {
      ...importBoundaries([hostImports, serverImports, nodeBuiltins]),
    },
  },
  {
    // The browser half of the example host. `server.ts` (Node) keeps its
    // `api/_auth` import; tests and Vite configs are outside this glob.
    files: ['examples/memory-host/src/**/*.ts'],
    rules: {
      ...importBoundaries([hostReachIn, hostServerEntry, nodeBuiltins]),
    },
  },
)
