import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))

function parseReadmeEnvVars(): string[] {
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  const section = readme.split('### Environment variables')[1]?.split('\n## ')[0] ?? ''
  const vars = new Set<string>()
  for (const match of section.matchAll(/^\|\s*`([A-Z][A-Z0-9_]+)`\s*\|/gm)) {
    vars.add(match[1]!)
  }
  return [...vars].sort()
}

function parseEnvExampleVars(): string[] {
  const envExample = readFileSync(join(root, '.env.example'), 'utf8')
  const vars = new Set<string>()
  for (const line of envExample.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const match = /^([A-Z][A-Z0-9_]+)=/.exec(trimmed)
    if (match) vars.add(match[1]!)
  }
  return [...vars].sort()
}

function parseHostCodeEnvVars(): string[] {
  const files = [
    ...readdirSync(join(root, 'api'))
      .filter((f) => f.endsWith('.ts'))
      .map((f) => join(root, 'api', f)),
    join(root, 'examples/memory-host/server.ts'),
  ]
  const vars = new Set<string>()
  for (const file of files) {
    const src = readFileSync(file, 'utf8')
    for (const m of src.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) {
      vars.add(m[1]!)
    }
    for (const m of src.matchAll(/\benv\[['"]([A-Z][A-Z0-9_]+)['"]\]/g)) {
      vars.add(m[1]!)
    }
    for (const m of src.matchAll(/(?:const|let|var)\s*\{([^}]+)\}\s*=\s*(?:process\.env|env)\b/g)) {
      for (const entry of m[1]!.split(',')) {
        const key = /^\s*([A-Z][A-Z0-9_]+)/.exec(entry)
        if (key) vars.add(key[1]!)
      }
    }
    // api/_auth.ts lists public Firebase config env keys in a tuple array
    for (const m of src.matchAll(/['"](FIREBASE_[A-Z0-9_]+)['"]/g)) {
      if (m[1] !== 'FIREBASE_CERTS_URL') vars.add(m[1]!)
    }
  }
  return [...vars].sort()
}

describe('documentation and example env parity', () => {
  it('keeps README.md environment variables, .env.example, and host code in sync', () => {
    const readmeVars = parseReadmeEnvVars()
    const envExampleVars = parseEnvExampleVars()
    const codeVars = parseHostCodeEnvVars()

    expect(readmeVars.length).toBeGreaterThan(0)
    expect(readmeVars).toEqual(codeVars)
    expect(envExampleVars).toEqual(codeVars)
  })
})
