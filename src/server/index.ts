/**
 * `@sqrdao/live-translate/server` — Node only. Never reaches browser code.
 *
 * Takes an API key and returns a short-lived client secret; it never returns the key.
 */

export {
  CLIENT_SECRETS_ENDPOINT,
  createDevStubToken,
  devStubTokenAllowed,
  isLoopbackHost,
  mintEphemeralToken,
  mintSessionToken,
  type FetchLike,
  type MintEphemeralTokenInput,
  type MintSessionTokenInput,
  type MintedToken,
  type SessionTokenGrant,
} from './token.js'

export {
  DEFAULT_TRANSCRIPTION_MODEL,
  TURN_SILENCE_MS,
  assertModelConfigured,
  buildLiveSessionConfig,
  type LiveSessionConfigInput,
} from '../openai/config.js'

export {
  assertLanguagePair,
  otherOf,
  type LangTag,
  type LanguageDetector,
  type LanguageNames,
  type LanguagePack,
  type LanguagePair,
} from '../lang/types.js'

export type { TokenGrant } from '../sink.js'
