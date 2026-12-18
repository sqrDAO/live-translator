import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  name: string
  exports: Record<string, { import: string }>
}

/**
 * One alias per `package.json#exports` entry, so a new entry point resolves
 * without being listed here too: `./lang/en-zh` → `./dist/lang/en-zh.js` →
 * `src/lang/en-zh.ts`. Each `find` is anchored, so the bare package name does
 * not also capture its subpaths.
 */
const sourceAliases = Object.entries(pkg.exports).map(([entry, { import: built }]) => ({
  find: new RegExp(`^${pkg.name}${entry.slice(1)}$`),
  replacement: fileURLToPath(new URL(built.replace(/^\.\/dist\//, './src/').replace(/\.js$/, '.ts'), import.meta.url)),
}))

/**
 * The whole suite runs with no network, no credentials and no emulator: every
 * socket is a stub behind the `createSocket` seam, every clock is fake or
 * injected, and the token exchange takes an injected `fetch`.
 */
export default defineConfig({
  resolve: {
    // The example host imports the package by name; resolve it from source so
    // its suite runs without a build step.
    alias: sourceAliases,
  },
  test: {
    include: ['test/**/*.test.ts', 'examples/**/test/**/*.test.ts'],
    // macOS AppleDouble sidecars on this exFAT/SMB volume; never source.
    exclude: ['**/node_modules/**', '**/dist/**', '**/._*'],
    environment: 'node',
    globals: false,
  },
})
