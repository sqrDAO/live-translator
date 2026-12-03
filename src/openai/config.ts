/**
 * OpenAI realtime translation session configuration.
 *
 * Two rules are encoded here:
 *   * the model name is read from configuration, never hard-coded
 *   * the full session config is pinned into the client secret the server
 *     mints, so a leaked secret can only open the session the server
 *     authorized: same model, same target language
 *
 * Isomorphic: the host's server pins it, and an operator diagnostics panel
 * may display it.
 *
 * WHAT MOVED WITH THE SWITCH FROM GEMINI LIVE (2026-12-03). The translation
 * model (`gpt-realtime-translate`) takes no instruction at all: no prompt, no
 * glossary, no per-session context. Everything the Gemini system instruction
 * used to carry is gone with it:
 *
 *   * the declared speaker language (`speakerLang`) is no longer pinned into
 *     the session. The engine's `forcedSourceLang` still labels every caption
 *     with the operator's choice; the model detects the input language itself
 *   * the programme context (event, session title, speakers, glossary) has no
 *     field to travel in
 *   * the model chooses its own turn boundaries. There is no VAD setting in a
 *     translation session, so `TURN_SILENCE_MS` below is an engine assumption,
 *     not a pinned value
 *
 * PROTOCOL CAVEAT (ADR-001): the field names below are from OpenAI's docs as
 * of 2026-12-03, not from a probe. Verify them per deployment.
 */

import { assertLanguagePair, otherOf, type LangTag, type LanguagePack } from '../lang/types.js'

/**
 * Silence the engine assumes ends a model turn.
 *
 * Gemini took this as `silenceDurationMs` and pinned it into the token. The
 * OpenAI translation session exposes no turn detection setting, so this is
 * now only the engine's own speech-run boundary (`SPEECH_RUN_GAP_MS` derives
 * from it). Kept at the value the run arithmetic was proven against; re-tune
 * it, in its own commit, once a rehearsal has measured where the model
 * actually breaks.
 */
export const TURN_SILENCE_MS = 800

/**
 * Source-language transcription, the model OpenAI's translation guide pairs
 * with `gpt-realtime-translate`. Without `audio.input.transcription` the
 * session emits no `session.input_transcript.delta`, and the engine has
 * nothing to put on the original line.
 */
export const DEFAULT_TRANSCRIPTION_MODEL = 'gpt-realtime-whisper'

export interface LiveSessionConfigInput {
  model: string
  /** The pair the feed interprets. */
  languages: LanguagePack
  target: LangTag
  /** Overrides `DEFAULT_TRANSCRIPTION_MODEL`. */
  transcriptionModel?: string
}

/**
 * The full `session` object for one target-language translation session.
 *
 * Two sessions per feed, one per target language, both fed the same audio:
 * the docs say to create one translation session per output language, which
 * is the shape the engine already had.
 *
 * The same-language session is the source-language discriminator. The model
 * "tries not to translate speech that is already in the selected output
 * language", so on English speech the `en` session emits an input transcript
 * and no output, and the `vi` session emits both, as the Gemini prompt's echo
 * clause made it behave.
 */
export function buildLiveSessionConfig(input: LiveSessionConfigInput): Record<string, unknown> {
  const { languages, target } = input
  assertLanguagePair(languages.pair)
  // Validates `target` is in the pair as a side effect.
  otherOf(languages.pair, target)
  if (!languages.names[target]) {
    throw new Error(`no display name configured for language ${JSON.stringify(target)}`)
  }

  return {
    model: input.model,
    audio: {
      input: {
        transcription: { model: input.transcriptionModel?.trim() || DEFAULT_TRANSCRIPTION_MODEL },
        // A conference feed is a handheld or lapel microphone, close to the
        // mouth. The engine's own VAD gate still runs before any of this.
        noise_reduction: { type: 'near_field' },
      },
      output: {
        // The pack's tag, sent as the language code: `en`, `vi`, `zh`. The
        // docs list Vietnamese and Chinese among the 13 output languages but
        // show only `es` and `fr` as codes, so `zh` is unverified (ADR-001).
        language: target,
      },
    },
  }
}

/** Sanity check before a rehearsal: the model name comes from configuration. */
export function assertModelConfigured(model: string | undefined): asserts model is string {
  if (!model || !model.trim()) {
    throw new Error(
      'The OpenAI translation model is not configured. The model name must come from host configuration and be verified before each deployment (ADR-001: measure, do not assume).',
    )
  }
}
