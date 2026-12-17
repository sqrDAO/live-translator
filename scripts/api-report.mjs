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
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Extractor, ExtractorConfig } from '@microsoft/api-extractor'

const root = new URL('..', import.meta.url).pathname
const local = process.argv.includes('--local')
const pkg = JSON.parse(readFileSync(new URL('package.json', `file://${root}`), 'utf8'))

let failed = false
for (const [entry, { types }] of Object.entries(pkg.exports)) {
  // '.' → live-translate, './lang/en-vi' → live-translate-lang-en-vi
  const reportName = [pkg.name.split('/').pop(), ...entry.split('/').slice(1)].join('-')
  const config = ExtractorConfig.prepare({
    configObject: {
      projectFolder: root,
      mainEntryPointFilePath: `<projectFolder>/${types}`,
      compiler: { tsconfigFilePath: '<projectFolder>/tsconfig.build.json' },
      apiReport: { enabled: true, reportFileName: `${reportName}.api.md`, reportFolder: '<projectFolder>/etc/', reportTempFolder: join(tmpdir(), 'live-translate-api') },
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
    packageJsonFullPath: `${root}package.json`,
  })
  const result = Extractor.invoke(config, { localBuild: local, showVerboseMessages: false })
  if (!result.succeeded) {
    failed = true
    console.error(`${reportName}: ${result.errorCount} error(s), ${result.warningCount} warning(s)`)
  }
}
if (failed) {
  console.error('Public API changed or invalid. If the change is intended: npm run api:update, then commit etc/.')
  process.exit(1)
}
