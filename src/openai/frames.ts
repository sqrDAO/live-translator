/**
 * Realtime translation event parsing.
 *
 * PROTOCOL CAVEAT (ADR-001): the event names below are from OpenAI's
 * translation server-event reference as of 2026-12-03, not from a probe.
 * Verify them per deployment.
 */

export interface ParsedLiveMessage {
  inputText?: string
  outputText?: string
  /**
   * Never set by this parser: the translation protocol has no turn lifecycle.
   * Kept because `transcript/coordinator.ts` honours it if a provider sends one.
   */
  turnComplete?: boolean
  /** `session.created` / `session.updated`: the session exists. Carries no text. */
  sessionReady?: boolean
  /** An `error` event. Most are recoverable; the session stays open. */
  error?: { code?: string; message: string }
  /** `session.closed`: the server finished the session. */
  closed?: boolean
}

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

  const event = payload as { type?: unknown; delta?: unknown; error?: { code?: unknown; message?: unknown } }
  switch (event.type) {
    case 'session.input_transcript.delta':
      return typeof event.delta === 'string' && event.delta ? { inputText: event.delta } : null
    case 'session.output_transcript.delta':
      return typeof event.delta === 'string' && event.delta ? { outputText: event.delta } : null
    case 'session.created':
    case 'session.updated':
      return { sessionReady: true }
    case 'session.closed':
      return { closed: true }
    case 'error': {
      const message = typeof event.error?.message === 'string' ? event.error.message : 'realtime session error'
      const code = typeof event.error?.code === 'string' ? event.error.code : undefined
      return { error: { message, ...(code ? { code } : {}) } }
    }
    default:
      // `session.output_audio.delta` lands here: the translated speech is
      // discarded unless a host adds playback, and the model offers no
      // text-only mode to stop it being sent.
      return null
  }
}
