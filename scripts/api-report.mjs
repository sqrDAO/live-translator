// @ts-check
/**
 * The public API report (issue #30): one `etc/*.api.md` per `package.json#exports`
 * entry, generated from the built `.d.ts` by API Extractor.
 *
 *   node scripts/api-report.mjs          fail if any report differs (verify, CI)
 *   node scripts/api-report.mjs --local  rewrite the reports after an intended change
 *
 * Run `npm run build` first. A changed report is the reviewable diff of a
 * public API change; commit it with the change that caused it.
 */
import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Extractor, ExtractorConfig } from '@microsoft/api-extractor'

// fileURLToPath, not URL.pathname: the latter keeps spaces percent-encoded and
// yields `/C:/…` on Windows, neither of which API Extractor accepts as a path.
const root = fileURLToPath(new URL('..', import.meta.url))
const packageJsonFullPath = fileURLToPath(new URL('../package.json', import.meta.url))
const local = process.argv.includes('--local')
const pkg = JSON.parse(readFileSync(packageJsonFullPath, 'utf8'))

// Keep './lang/en-vi' distinct from './lang-en-vi'. Check for collisions
// (e.g. './lang__en-vi') before --local can remove or overwrite any report.
const baseName = pkg.name.split('/').pop()
const expected = new Map()
for (const entry of Object.keys(pkg.exports)) {
  const name = entry === '.' ? baseName : `${baseName}-${entry.slice(2).replaceAll('/', '__')}`
  const file = `${name}.api.md`
  if (expected.has(file)) {
    console.error(`Exports ${expected.get(file)} and ${entry} both map to etc/${file}`)
    process.exit(1)
  }
  expected.set(file, entry)
}

let failed = false

// A report with no matching export is a removed entry point: a breaking change
// the per-export loop below would never see.
const reportsDir = join(root, 'etc')
for (const file of readdirSync(reportsDir).filter((f) => f.endsWith('.api.md') && !expected.has(f))) {
  if (local) {
    rmSync(join(reportsDir, file))
    console.log(`Removed obsolete report etc/${file}`)
  } else {
    failed = true
    console.error(`etc/${file} has no matching package.json#exports entry (entry point removed?)`)
  }
}

for (const [file, entry] of expected) {
  const { types } = pkg.exports[entry]
  const config = ExtractorConfig.prepare({
    configObject: {
      projectFolder: root,
      mainEntryPointFilePath: `<projectFolder>/${types}`,
      compiler: { tsconfigFilePath: '<projectFolder>/tsconfig.build.json' },
      apiReport: { enabled: true, reportFileName: file, reportFolder: '<projectFolder>/etc/', reportTempFolder: join(tmpdir(), 'live-translate-api') },
      docModel: { enabled: false },
      dtsRollup: { enabled: false },
      tsdocMetadata: { enabled: false },
      messages: {
        // A public signature that names an unexported type: a host could
        // receive the value but not name its type. Export it or stop using it.
        extractorMessageReporting: { 'ae-forgotten-export': { logLevel: 'error' }, 'ae-missing-release-tag': { logLevel: 'none' } },
        // The comments are written for people, not for TSDoc tooling.
        tsdocMessageReporting: { default: { logLevel: 'none' } },
      },
    },
    configObjectFullPath: undefined,
    packageJsonFullPath,
  })
  const result = Extractor.invoke(config, { localBuild: local, showVerboseMessages: false })
  if (!result.succeeded) {
    failed = true
    console.error(`${file}: ${result.errorCount} error(s), ${result.warningCount} warning(s)`)
  }
}
if (failed) {
  console.error('Public API changed or invalid. If the change is intended: npm run api:update, then commit etc/.')
  process.exit(1)
}
