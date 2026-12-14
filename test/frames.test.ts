import { describe, expect, it } from 'vitest'

import { parseLiveMessage } from '../src/openai/frames'

const event = (payload: Record<string, unknown>): string => JSON.stringify(payload)

// The exhaustive mapping is a property in `event-contract.test.ts`, driven by
// the server-event schema; these are the named examples.
describe('translation events', () => {
  it('reads the source transcript delta as input text', async () => {
    const parsed = await parseLiveMessage(event({ type: 'session.input_transcript.delta', delta: 'Good morning' }))
    expect(parsed).toEqual({ kind: 'input', text: 'Good morning' })
  })

  it('reads the translated transcript delta as output text, spaces untouched', async () => {
    const parsed = await parseLiveMessage(event({ type: 'session.output_transcript.delta', delta: ' buổi sáng', elapsed_ms: 400 }))
    expect(parsed).toEqual({ kind: 'output', text: ' buổi sáng' })
  })

  it('ignores an empty delta', async () => {
    expect(await parseLiveMessage(event({ type: 'session.output_transcript.delta', delta: '' }))).toBeNull()
  })

  it('reports session lifecycle without text', async () => {
    expect(await parseLiveMessage(event({ type: 'session.created', session: {} }))).toEqual({ kind: 'ready' })
    expect(await parseLiveMessage(event({ type: 'session.updated', session: {} }))).toEqual({ kind: 'ready' })
    expect(await parseLiveMessage(event({ type: 'session.closed' }))).toEqual({ kind: 'closed' })
  })

  it('reads an error event', async () => {
    const parsed = await parseLiveMessage(
      event({ type: 'error', error: { type: 'invalid_request_error', code: 'bad_audio', message: 'nope' } }),
    )
    expect(parsed).toEqual({ kind: 'error', error: { code: 'bad_audio', message: 'nope' } })
  })

  it('drops translated audio and unknown events', async () => {
    expect(await parseLiveMessage(event({ type: 'session.output_audio.delta', delta: 'AAAA' }))).toBeNull()
    expect(await parseLiveMessage(event({ type: 'something.new' }))).toBeNull()
  })

  it('ignores what is not JSON, what is not text, and JSON that is not an event', async () => {
    expect(await parseLiveMessage('not json')).toBeNull()
    expect(await parseLiveMessage(42)).toBeNull()
    expect(await parseLiveMessage('null')).toBeNull()
    expect(await parseLiveMessage('"session.closed"')).toBeNull()
  })

  it('decodes an ArrayBuffer event', async () => {
    const bytes = new TextEncoder().encode(event({ type: 'session.input_transcript.delta', delta: 'Hi' }))
    expect(await parseLiveMessage(bytes.buffer)).toEqual({ kind: 'input', text: 'Hi' })
  })
})
