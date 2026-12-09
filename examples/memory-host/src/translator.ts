/**
 * The translation engine, kept out of the page's first script.
 *
 * Nobody at the sign-in gate (signed out, waiting, unverified or denied) can
 * use it, so the gate must not wait for it to download and parse. `main.ts`
 * imports this module once the person is approved, and Vite gives it a chunk
 * of its own. The language packs stay in the first script: they are small, and
 * the pair and direction controls are built from them before sign-in.
 */
export { DEFAULT_DEVICE_STORAGE_KEY, LiveTranslateEngine, createWebRtcChannel } from '@sqrdao/live-translate'
