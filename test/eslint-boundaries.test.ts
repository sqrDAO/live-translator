import { ESLint } from 'eslint'
import { beforeAll, describe, expect, it } from 'vitest'

/**
 * Regression cases for the boundary rules in `eslint.config.js` (issue #28):
 * each snippet is linted as if it lived at the given path, against the real
 * config, and only the boundary rules' findings are kept.
 */
const eslint = new ESLint()
const boundaryRules = new Set(['no-restricted-imports', 'no-restricted-syntax', 'boundaries/no-restricted-dynamic-imports'])

async function violations(filePath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath })
  return (result?.messages ?? []).flatMap((m) => {
    if (m.fatal) throw new Error(`${filePath}: ${m.message}`)
    return m.ruleId && boundaryRules.has(m.ruleId) ? [m.ruleId] : []
  })
}

const engine = 'src/audio/boundary-probe.ts'
const server = 'src/server/boundary-probe.ts'
const host = 'examples/memory-host/src/boundary-probe.ts'

// The first lint loads the config and the TypeScript parser; keep that cost
// out of the per-case timeout.
beforeAll(() => violations(engine, 'export {}'), 60_000)

describe('browser engine (src/** outside src/server/**)', () => {
  it.each([
    ["import { createHash } from 'node:crypto'\nexport { createHash }", 'no-restricted-imports'],
    ["export { createHash } from 'crypto'", 'no-restricted-imports'],
    ["export const m = await import('node:crypto')", 'boundaries/no-restricted-dynamic-imports'],
    ["export const m = await import('fs/promises')", 'boundaries/no-restricted-dynamic-imports'],
    ['export const m = await import(`node:fs`)', 'boundaries/no-restricted-dynamic-imports'],
    ["export const m = await import('../server/index.js')", 'boundaries/no-restricted-dynamic-imports'],
    ["export const m = await import('@sqrdao/live-translate/server')", 'boundaries/no-restricted-dynamic-imports'],
    ["export const m = await import('../../api/_auth.js')", 'boundaries/no-restricted-dynamic-imports'],
    ["import { mintSessionToken } from '../server/index.js'\nexport { mintSessionToken }", 'no-restricted-imports'],
  ])('rejects %s', async (code, rule) => {
    expect(await violations(engine, code)).toEqual([rule])
  })

  it.each([
    'export const k = process.env.OPENAI_API_KEY',
    "export const k = process['env']",
    'export const k = globalThis.process.env',
    'export const k = import.meta.env',
    "export const k = import.meta['env']",
    'const { env } = process\nexport { env }',
    "const { 'env': e } = process\nexport { e }",
    'const { env } = import.meta\nexport { env }',
    'let env: unknown\n;({ env } = process)\nexport { env }',
    'export function f({ env } = process) { return env }',
  ])('rejects the env read %s', async (code) => {
    expect(await violations(engine, code)).toEqual(['no-restricted-syntax'])
  })

  it.each([
    "export const m = await import('./capture.js')",
    "import { merge } from '../transcript/merge.js'\nexport { merge }",
    'export const env = { mode: "test" }.mode',
    'const { env } = { env: 1 }\nexport { env }',
  ])('allows %s', async (code) => {
    expect(await violations(engine, code)).toEqual([])
  })
})

describe('Node-only ./server entry (src/server/**)', () => {
  it.each([
    "import { createHash } from 'node:crypto'\nexport { createHash }",
    "export const m = await import('node:crypto')",
  ])('allows %s', async (code) => {
    expect(await violations(server, code)).toEqual([])
  })

  it.each([
    ["export const m = await import('../../api/_auth.js')", 'boundaries/no-restricted-dynamic-imports'],
    ['export const k = process.env.OPENAI_API_KEY', 'no-restricted-syntax'],
  ])('still rejects %s', async (code, rule) => {
    expect(await violations(server, code)).toEqual([rule])
  })
})

describe('memory host browser code (examples/memory-host/src/**)', () => {
  it.each([
    ["import { mintSessionToken } from '@sqrdao/live-translate/server'\nexport { mintSessionToken }", 'no-restricted-imports'],
    ["export const m = await import('@sqrdao/live-translate/server')", 'boundaries/no-restricted-dynamic-imports'],
    ["export const m = await import('node:crypto')", 'boundaries/no-restricted-dynamic-imports'],
    ["export const m = await import('../../../src/index.js')", 'boundaries/no-restricted-dynamic-imports'],
    ["export const m = await import('../../../api/_auth.js')", 'boundaries/no-restricted-dynamic-imports'],
  ])('rejects %s', async (code, rule) => {
    expect(await violations(host, code)).toEqual([rule])
  })

  it.each([
    "import { createTranslator } from '@sqrdao/live-translate'\nexport { createTranslator }",
    "import { enVi } from '@sqrdao/live-translate/lang/en-vi'\nexport { enVi }",
    "export const m = await import('@sqrdao/live-translate/lang/vi-zh')",
    "export const m = await import('./theme.js')",
  ])('allows %s', async (code) => {
    expect(await violations(host, code)).toEqual([])
  })
})
