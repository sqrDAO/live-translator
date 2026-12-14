import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import fc from 'fast-check'
import * as v from 'valibot'
import { describe, expect, it } from 'vitest'

import { parseLiveMessage, type ParsedLiveMessage } from '../src/openai/frames'
import { loadFixture } from './support/replay'
import {
  arbitraryServerEvent,
  arbitraryUnknownType,
  ServerEvent,
  SERVER_EVENT_TYPES,
  translationSession,
} from './support/server-events'

const fixtureDir = fileURLToPath(new URL('./fixtures/live-frames/', import.meta.url))
const fixtures = readdirSync(fixtureDir).filter((name) => name.endsWith('.jsonl') && !name.startsWith('._'))

describe('replay fixtures conform to the server-event schema', () => {
  it('finds the authored fixtures', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(6)
  })

  it.each(fixtures)('%s', (name) => {
    const records = loadFixture(name)
    expect(records.length).toBeGreaterThan(0)
    for (const [index, record] of records.entries()) {
      // Exactly one directive per record: a frame for a target, a close, or a reopen.
      const directives = [record.frame !== undefined, record.close !== undefined, record.reopen !== undefined]
      expect(directives.filter(Boolean), `${name} record ${index}`).toHaveLength(1)
      expect(Number.isFinite(record.atMs), `${name} record ${index} atMs`).toBe(true)
      if (record.frame === undefined) continue
      expect(record.target, `${name} record ${index} target`).toBeTypeOf('string')
      const frames: unknown[] = Array.isArray(record.frame) ? record.frame : [record.frame]
      for (const frame of frames) {
        const result = v.safeParse(ServerEvent, frame)
        expect(result.success, `${name} record ${index}: ${JSON.stringify(frame)} ${result.issues ? v.summarize(result.issues) : ''}`).toBe(true)
      }
    }
  })

  it('is monotonic in time within each fixture', () => {
    for (const name of fixtures) {
      const times = loadFixture(name).map((record) => record.atMs)
      expect([...times].sort((a, b) => a - b), name).toEqual(times)
    }
  })
})

describe('the server-event schema rejects what the reference requires', () => {
  const conforming: Record<string, Record<string, unknown>> = {
    'session.input_transcript.delta': { type: 'session.input_transcript.delta', event_id: 'event_1', delta: 'Hello' },
    'session.output_transcript.delta': { type: 'session.output_transcript.delta', event_id: 'event_1', delta: 'Xin chào' },
    'session.created': { type: 'session.created', event_id: 'event_1', session: translationSession() },
    'session.updated': { type: 'session.updated', event_id: 'event_1', session: translationSession() },
    'session.closed': { type: 'session.closed', event_id: 'event_1' },
    error: { type: 'error', event_id: 'event_1', error: { message: 'nope' } },
  }

  it('covers every event type the schema knows', () => {
    expect(Object.keys(conforming).sort()).toEqual([...SERVER_EVENT_TYPES].sort())
  })

  it.each(Object.entries(conforming))('accepts a complete %s', (_type, event) => {
    expect(v.is(ServerEvent, event)).toBe(true)
  })

  it.each(Object.entries(conforming))('rejects %s without an event_id', (_type, event) => {
    const { event_id: _omitted, ...rest } = event
    expect(v.is(ServerEvent, rest)).toBe(false)
    expect(v.is(ServerEvent, { ...rest, event_id: '' })).toBe(false)
  })

  const requiredSessionFields = ['id', 'type', 'model', 'audio', 'expires_at'] as const
  const lifecycle = ['session.created', 'session.updated'] as const

  it.each(lifecycle.flatMap((type) => requiredSessionFields.map((field) => [type, field] as const)))(
    'rejects %s whose session omits %s',
    (type, field) => {
      const { [field]: _omitted, ...session } = translationSession()
      expect(v.is(ServerEvent, { ...conforming[type], session })).toBe(false)
    },
  )

  it.each(lifecycle)('rejects %s with an empty session', (type) => {
    expect(v.is(ServerEvent, { ...conforming[type], session: {} })).toBe(false)
  })
})

/** What the parser must answer for one schema-conforming event. */
function expected(event: ServerEvent): ParsedLiveMessage | null {
  switch (event.type) {
    case 'session.input_transcript.delta':
      return event.delta ? { kind: 'input', text: event.delta } : null
    case 'session.output_transcript.delta':
      return event.delta ? { kind: 'output', text: event.delta } : null
    case 'session.created':
    case 'session.updated':
      return { kind: 'ready' }
    case 'session.closed':
      return { kind: 'closed' }
    case 'error':
      return {
        kind: 'error',
        error: { message: event.error.message, ...(event.error.code ? { code: event.error.code } : {}) },
      }
    default:
      return event satisfies never
  }
}

describe('parseLiveMessage against the schema', () => {
  it('the arbitraries generate only schema-conforming events', () => {
    fc.assert(fc.property(arbitraryServerEvent, (event) => v.is(ServerEvent, event)))
  })

  it('maps every conforming event to exactly one kind', async () => {
    await fc.assert(
      fc.asyncProperty(arbitraryServerEvent, async (event) => {
        expect(await parseLiveMessage(JSON.stringify(event))).toEqual(expected(event))
      }),
    )
  })

  it('decodes the same event identically from a string, an ArrayBuffer and a Blob', async () => {
    await fc.assert(
      fc.asyncProperty(arbitraryServerEvent, async (event) => {
        const text = JSON.stringify(event)
        const fromString = await parseLiveMessage(text)
        expect(await parseLiveMessage(new TextEncoder().encode(text).buffer)).toEqual(fromString)
        expect(await parseLiveMessage(new Blob([text]))).toEqual(fromString)
      }),
      { numRuns: 50 },
    )
  })

  it('ignores every event type the schema does not know', async () => {
    await fc.assert(
      fc.asyncProperty(arbitraryUnknownType, deltaOrNothing(), async (type, delta) => {
        expect(await parseLiveMessage(JSON.stringify({ type, ...delta }))).toBeNull()
      }),
    )
  })

  it('never throws on arbitrary JSON', async () => {
    await fc.assert(
      fc.asyncProperty(fc.jsonValue(), async (value) => {
        await expect(parseLiveMessage(JSON.stringify(value))).resolves.not.toThrow()
      }),
    )
  })

  it('knows the four events ADR-001 tells every deployment to verify', () => {
    expect(SERVER_EVENT_TYPES).toEqual(
      expect.arrayContaining([
        'session.input_transcript.delta',
        'session.output_transcript.delta',
        'session.closed',
        'error',
      ]),
    )
  })
})

function deltaOrNothing(): fc.Arbitrary<Record<string, unknown>> {
  return fc.oneof(fc.constant({}), fc.string().map((delta) => ({ delta })))
}
