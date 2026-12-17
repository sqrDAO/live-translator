import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  name: string
  exports: Record<string, { import: string }>
}

/** One anchored alias per `package.json#exports` entry, `./dist/*.js` → `src/*.ts`, as in the root config. */
const sourceAliases = Object.entries(pkg.exports).map(([entry, { import: built }]) => ({
  find: new RegExp(`^${pkg.name}${entry.slice(1)}$`),
  replacement: fileURLToPath(new URL(built.replace(/^\.\/dist\//, '../../src/').replace(/\.js$/, '.ts'), import.meta.url)),
}))

/**
 * The example's own suite, run from this directory (`npm test`, as the README
 * says). The root config covers these files too when the whole repo is tested;
 * this one exists so the documented command works on its own.
 *
 * It resolves the package from source for the same reason `vite.config.ts`
 * does — no build step — and carries the root's AppleDouble exclude, without
 * which `._memory-sink.test.ts` is handed to esbuild as if it were TypeScript.
 */
export default defineConfig({
  resolve: {
    alias: sourceAliases,
  },
  test: {
    include: ['test/**/*.test.ts'],
    // macOS AppleDouble sidecars on this exFAT/SMB volume; never source.
    exclude: ['**/node_modules/**', '**/dist/**', '**/._*'],
    environment: 'node',
    globals: false,
  },
})
