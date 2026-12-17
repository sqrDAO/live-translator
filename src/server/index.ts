/**
 * `@sqrdao/live-translate/server` — Node only. Never reaches browser code.
 *
 * Takes an API key and returns a short-lived client secret; it never returns the key.
 * Public API, snapshotted in `etc/live-translate-server.api.md`.
 */

export {
  createDevStubToken,
  devStubTokenAllowed,
  mintSessionToken,
  type FetchLike,
  type MintSessionTokenInput,
  type SessionTokenGrant,
} from './token.js'

export type { LiveSessionConfigInput } from '../openai/config.js'

export type { LangTag, LanguageDetector, LanguageNames, LanguagePack, LanguagePair } from '../lang/types.js'

export type { TokenGrant } from '../sink.js'
