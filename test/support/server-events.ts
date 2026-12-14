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
 * but every field the parser reads is required and typed.
 */

import fc from 'fast-check'
import * as v from 'valibot'

const transcriptDelta = <T extends string>(type: T) =>
  v.looseObject({
    type: v.literal(type),
    event_id: v.optional(v.string()),
    /** Append-only: only the new text, leading space included. */
    delta: v.string(),
  })

export const InputTranscriptDelta = transcriptDelta('session.input_transcript.delta')
export const OutputTranscriptDelta = transcriptDelta('session.output_transcript.delta')

const sessionLifecycle = <T extends string>(type: T) =>
  v.looseObject({
    type: v.literal(type),
    event_id: v.optional(v.string()),
    session: v.looseObject({}),
  })

export const SessionCreated = sessionLifecycle('session.created')
export const SessionUpdated = sessionLifecycle('session.updated')

export const SessionClosed = v.looseObject({
  type: v.literal('session.closed'),
  event_id: v.optional(v.string()),
})

export const ErrorEvent = v.looseObject({
  type: v.literal('error'),
  event_id: v.optional(v.string()),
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

const eventId = fc.option(fc.string({ minLength: 1, maxLength: 12 }).map((s) => `event_${s}`), { nil: undefined })
const withId = <T extends object>(event: T, id: string | undefined): T => (id === undefined ? event : { ...event, event_id: id })

/** Delta text, including the empty string and leading/trailing spaces. */
export const deltaText = fc.oneof(
  fc.string({ maxLength: 24 }),
  fc.constantFrom('', ' ', ' buổi sáng', 'Hello,', ' 你好'),
)

export const arbitraryServerEvent: fc.Arbitrary<ServerEvent> = fc.oneof(
  fc.tuple(fc.constantFrom('session.input_transcript.delta', 'session.output_transcript.delta'), deltaText, eventId)
    .map(([type, delta, id]) => withId({ type, delta }, id) as ServerEvent),
  fc.tuple(fc.constantFrom('session.created', 'session.updated'), eventId)
    .map(([type, id]) => withId({ type, session: { model: 'gpt-realtime-translate' } }, id) as ServerEvent),
  eventId.map((id) => withId({ type: 'session.closed' as const }, id)),
  fc.tuple(
    fc.option(fc.string({ maxLength: 16 }), { nil: undefined }),
    fc.option(fc.option(fc.string({ maxLength: 16 }), { nil: null }), { nil: undefined }),
    fc.string({ maxLength: 40 }),
    eventId,
  ).map(([type, code, message, id]) =>
    withId({
      type: 'error' as const,
      error: { ...(type === undefined ? {} : { type }), ...(code === undefined ? {} : { code }), message },
    }, id),
  ),
)

/** A `type` the schema does not know (translated audio, or anything new). */
export const arbitraryUnknownType = fc.oneof(
  fc.constant('session.output_audio.delta'),
  fc.string({ maxLength: 32 }).filter((type) => !(SERVER_EVENT_TYPES as readonly string[]).includes(type)),
)
