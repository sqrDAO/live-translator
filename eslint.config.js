// @ts-check
import js from '@eslint/js'
import { builtinModules } from 'node:module'
import tseslint from 'typescript-eslint'

// The README's boundary rules (issue #28), enforced here rather than in review.

/** Node built-ins, bare (`crypto`) and prefixed (`node:crypto`, `node:fs/promises`). */
const nodeBuiltins = {
  group: ['node:*', ...builtinModules.filter((name) => !name.startsWith('_')).flatMap((name) => [name, `${name}/*`])],
  message: 'Node built-ins are allowed only in `src/server/**` (the Node-only `./server` entry); the engine must stay browser-safe.',
}

/** `src/**` never imports a host: the serverless functions or the example app. */
const hostImports = {
  regex: '^(\\.\\./)+(api|examples)(/|$)',
  message: 'The engine asserts nothing about storage, identity or the surface: `src/**` must not import `api/**` or `examples/**`.',
}

/** The browser engine never reaches into the Node-only `./server` entry. */
const serverImports = {
  regex: '^(\\.{1,2}/(.*/)?server(/|\\.js$|$)|@sqrdao/live-translate/server$)',
  message: '`src/server/**` is the Node-only `./server` entry; the browser engine must not import it.',
}

/** A browser host talks to the package by name, never to its source or the Node-only API. */
const hostReachIn = {
  regex: '^(\\.\\./){2,}(src|api)(/|$)',
  message:
    'The example host imports the package by name (`@sqrdao/live-translate`), not `src/**`; `api/**` is Node-only (`api/_auth.ts` pulls `node:crypto`).',
}

/** `process.env` / `import.meta.env`, dotted or bracketed. */
const envReads = [
  {
    selector: "MemberExpression[object.name='process'][property.name='env']",
    message: 'The engine never sees an API key and reads no env vars: the host passes configuration in.',
  },
  {
    selector: "MemberExpression[object.name='process'][property.value='env']",
    message: 'The engine never sees an API key and reads no env vars: the host passes configuration in.',
  },
  {
    selector: "MemberExpression[object.type='MetaProperty'][property.name='env']",
    message: 'The engine never sees an API key and reads no env vars: the host passes configuration in.',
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
    rules: {
      // The engine reads optional protocol fields defensively; `_`-prefixed
      // names are the conventional "deliberately unused".
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
  {
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...envReads],
      'no-restricted-imports': ['error', { patterns: [hostImports] }],
    },
  },
  {
    // Everything but the Node-only `./server` entry ships to the browser.
    files: ['src/**/*.ts'],
    ignores: ['src/server/**'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [hostImports, serverImports, nodeBuiltins] }],
    },
  },
  {
    // The browser half of the example host. `server.ts` (Node) keeps its
    // `api/_auth` import; tests and Vite configs are outside this glob.
    files: ['examples/memory-host/src/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [hostReachIn, nodeBuiltins] }],
    },
  },
)
