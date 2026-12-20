/**
 * `@sqrdao/live-translate` — the browser engine.
 *
 * Construct a `LiveTranslateEngine` with a `LanguagePack`, a `CaptionSink`
 * and a `mintToken`; call `unlockAudioSync()` inside the user's tap and then
 * `start()`. See README.md for the host contract.
 *
 * This file is the public API, and `etc/live-translate.api.md` is its
 * reviewed snapshot. Export only what a host calls, implements or receives:
 * the engine, the three ports, the two optional seams and the payload types
 * of their callbacks. Merge, coordination, reconnect, PCM and tuning
 * constants are internal; tests import them from their own modules.
 */

export {
  LiveTranslateEngine,
  type EngineOptions,
  type EnginePhase,
  type EngineStartOptions,
  type LatencyReport,
  type MicrophoneOptions,
} from './engine.js'

export {
  PublicationMovedError,
  type CaptionSink,
  type FeedDeathReason,
  type FeedStatus,
  type MintToken,
  type PublishableUtterance,
  type TokenGrant,
} from './sink.js'

export type { LangTag, LanguageDetector, LanguageNames, LanguagePack, LanguagePair } from './lang/types.js'

export { DEFAULT_DEVICE_STORAGE_KEY, type CaptureDiagnostics } from './audio/capture.js'
export type { AudioFeed } from './audio/track-feed.js'

export {
  createWebRtcChannel,
  type CreateRealtimeChannel,
  type RealtimeChannel,
  type RealtimeChannelInput,
} from './session/webrtc.js'

export type { SessionErrorInfo, SocketCloseInfo } from './session/live-session.js'
export type { LatencySnapshot } from './transcript/latency.js'
