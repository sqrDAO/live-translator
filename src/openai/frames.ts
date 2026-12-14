/**
 * Realtime translation event parsing.
 *
 * PROTOCOL CAVEAT (ADR-001): the event names below are from OpenAI's
 * translation server-event reference as of 2026-12-03, not from a probe.
 * Verify them per deployment.
 */

/**
 * One parsed data-channel event, by kind. Exactly one meaning per event, so a
 * consumer `switch`es on `kind` and the compiler checks it covered them all.
 *
 * There is no turn-completion kind: the translation protocol has no turn
 * lifecycle, and idle retirement (`transcript/coordinator.ts`) is the only turn
 * boundary. The Gemini-era `turnComplete` flag was never set by this parser and
 * was removed (issue #29) rather than kept as an untested branch.
 */
export type ParsedLiveMessage =
  /** `session.input_transcript.delta`: new source-transcript text (non-empty). */
  | { kind: 'input'; text: string }
  /** `session.output_transcript.delta`: new translated text (non-empty). */
  | { kind: 'output'; text: string }
  /** `session.created` / `session.updated`: the session exists. Carries no text. */
  | { kind: 'ready' }
  /** `session.closed`: the server finished the session. */
  | { kind: 'closed' }
  /** An `error` event. Most are recoverable; the session stays open. */
  | { kind: 'error'; error: { code?: string; message: string } }

/** The kinds that carry transcript text. */
export type TranscriptMessage = Extract<ParsedLiveMessage, { kind: 'input' | 'output' }>

/**
 * Defensive parse of one data-channel event.
 *
 * The channel delivers a string, but a Blob or ArrayBuffer is decoded too,
 * and every field is read optionally: an unrecognized event is ignored rather
 * than throwing inside a channel handler.
 *
 * Transcript events are append-only deltas, not snapshots: the text here is
 * only the new text, and `transcript/merge.ts` accumulates it. The docs say
 * not to insert spaces between deltas, which is what the merge already does.
 */
export async function parseLiveMessage(data: unknown): Promise<ParsedLiveMessage | null> {
  let text: string
  if (typeof data === 'string') text = data
  else if (typeof Blob !== 'undefined' && data instanceof Blob) text = await data.text()
  else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(data)
  else return null

  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    return null
  }

  // `null`, a number or an array is valid JSON but not an event; reading
  // `.type` off `null` threw inside the channel handler (found by the
  // property test in `test/event-contract.test.ts`).
  if (typeof payload !== 'object' || payload === null) return null
  const event = payload as { type?: unknown; delta?: unknown; error?: { code?: unknown; message?: unknown } }
  switch (event.type) {
    case 'session.input_transcript.delta':
      return typeof event.delta === 'string' && event.delta ? { kind: 'input', text: event.delta } : null
    case 'session.output_transcript.delta':
      return typeof event.delta === 'string' && event.delta ? { kind: 'output', text: event.delta } : null
    case 'session.created':
    case 'session.updated':
      return { kind: 'ready' }
    case 'session.closed':
      return { kind: 'closed' }
    case 'error': {
      const message = typeof event.error?.message === 'string' ? event.error.message : 'realtime session error'
      const code = typeof event.error?.code === 'string' ? event.error.code : undefined
      return { kind: 'error', error: { message, ...(code ? { code } : {}) } }
    }
    default:
      // `session.output_audio.delta` lands here: the translated speech is
      // discarded unless a host adds playback, and the model offers no
      // text-only mode to stop it being sent.
      return null
  }
}
