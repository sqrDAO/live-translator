/**
 * The translation server-event contract, in one place (issue #29).
 *
 * A schema for the events `parseLiveMessage` reads, transcribed from OpenAI's
 * translation server-event reference as of 2026-12-03 (README, ADR-001: the
 * four events every deployment verifies, plus the `session.created` /
 * `session.updated` the parser also recognizes). Every authored replay
 * fixture is validated against it, and the parser's tests draw their inputs
 * from the arbitraries below, which are checked against it too.
 *
 * When a probe shows the API moved, change it HERE first ("the API wins"):
 * the fixtures that no longer conform and the parser cases that no longer
 * hold are then the to-do list. Objects are loose — the API may add fields —
 * but every field the parser reads, and every field the reference marks
 * required (`event_id`; a lifecycle event's `session.id`, `type`, `model`,
 * `audio` and `expires_at`), is required and typed. The production parser
 * stays tolerant of their absence; the schema is what fixtures must meet.
 */

import fc from 'fast-check'
import * as v from 'valibot'

/** Every server event carries a non-empty `event_id`. */
const EventId = v.pipe(v.string(), v.minLength(1))

/**
 * The session object `session.created` / `session.updated` carry. Only the
 * fields the reference documents as always present; the rest stay loose.
 */
export const TranslationSession = v.looseObject({
  id: v.pipe(v.string(), v.minLength(1)),
  type: v.pipe(v.string(), v.minLength(1)),
  model: v.pipe(v.string(), v.minLength(1)),
  audio: v.looseObject({}),
  expires_at: v.number(),
})

const transcriptDelta = <T extends string>(type: T) =>
  v.looseObject({
    type: v.literal(type),
    event_id: EventId,
    /** Append-only: only the new text, leading space included. */
    delta: v.string(),
  })

export const InputTranscriptDelta = transcriptDelta('session.input_transcript.delta')
export const OutputTranscriptDelta = transcriptDelta('session.output_transcript.delta')

const sessionLifecycle = <T extends string>(type: T) =>
  v.looseObject({
    type: v.literal(type),
    event_id: EventId,
    session: TranslationSession,
  })

export const SessionCreated = sessionLifecycle('session.created')
export const SessionUpdated = sessionLifecycle('session.updated')

export const SessionClosed = v.looseObject({
  type: v.literal('session.closed'),
  event_id: EventId,
})

export const ErrorEvent = v.looseObject({
  type: v.literal('error'),
  event_id: EventId,
  error: v.looseObject({
    type: v.optional(v.string()),
    code: v.optional(v.nullable(v.string())),
    message: v.string(),
    param: v.optional(v.nullable(v.string())),
  }),
})

/** Every server event the engine acts on. */
export const ServerEvent = v.variant('type', [
  InputTranscriptDelta,
  OutputTranscriptDelta,
  SessionCreated,
  SessionUpdated,
  SessionClosed,
  ErrorEvent,
])

export type ServerEvent = v.InferOutput<typeof ServerEvent>

/** The `type`s the schema knows; anything else the parser must ignore. */
export const SERVER_EVENT_TYPES = ServerEvent.options.map((option) => option.entries.type.literal)

// ---------------------------------------------------------------------------
// Arbitraries: schema-conforming events for property tests.
// ---------------------------------------------------------------------------

export const eventId = fc.string({ minLength: 1, maxLength: 12 }).map((s) => `event_${s}`)

/** A session object carrying every field the reference requires. */
export function translationSession(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'sess_fixture',
    type: 'translation',
    model: 'gpt-realtime-translate',
    audio: { input: { format: { type: 'audio/pcm', rate: 24_000 } } },
    expires_at: 1_786_600_000,
    ...overrides,
  }
}

/** Delta text, including the empty string and leading/trailing spaces. */
export const deltaText = fc.oneof(
  fc.string({ maxLength: 24 }),
  fc.constantFrom('', ' ', ' buổi sáng', 'Hello,', ' 你好'),
)

export const arbitraryServerEvent: fc.Arbitrary<ServerEvent> = fc.oneof(
  fc.tuple(fc.constantFrom('session.input_transcript.delta', 'session.output_transcript.delta'), deltaText, eventId)
    .map(([type, delta, event_id]) => ({ type, event_id, delta }) as ServerEvent),
  fc.tuple(fc.constantFrom('session.created', 'session.updated'), eventId)
    .map(([type, event_id]) => ({ type, event_id, session: translationSession() }) as ServerEvent),
  eventId.map((event_id) => ({ type: 'session.closed' as const, event_id })),
  fc.tuple(
    fc.option(fc.string({ maxLength: 16 }), { nil: undefined }),
    fc.option(fc.option(fc.string({ maxLength: 16 }), { nil: null }), { nil: undefined }),
    fc.string({ maxLength: 40 }),
    eventId,
  ).map(([type, code, message, event_id]) => ({
    type: 'error' as const,
    event_id,
    error: { ...(type === undefined ? {} : { type }), ...(code === undefined ? {} : { code }), message },
  })),
)

/** A `type` the schema does not know (translated audio, or anything new). */
export const arbitraryUnknownType = fc.oneof(
  fc.constant('session.output_audio.delta'),
  fc.string({ maxLength: 32 }).filter((type) => !(SERVER_EVENT_TYPES as readonly string[]).includes(type)),
)
