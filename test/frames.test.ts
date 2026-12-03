import { describe, expect, it } from 'vitest'

import { parseLiveMessage } from '../src/openai/frames'

const event = (payload: Record<string, unknown>): string => JSON.stringify(payload)

describe('translation events', () => {
  it('reads the source transcript delta as input text', async () => {
    const parsed = await parseLiveMessage(event({ type: 'session.input_transcript.delta', delta: 'Good morning' }))
    expect(parsed).toEqual({ inputText: 'Good morning' })
  })

  it('reads the translated transcript delta as output text, spaces untouched', async () => {
    const parsed = await parseLiveMessage(event({ type: 'session.output_transcript.delta', delta: ' buổi sáng', elapsed_ms: 400 }))
    expect(parsed).toEqual({ outputText: ' buổi sáng' })
  })

  it('ignores an empty delta', async () => {
    expect(await parseLiveMessage(event({ type: 'session.output_transcript.delta', delta: '' }))).toBeNull()
  })

  it('reports session lifecycle without text', async () => {
    expect(await parseLiveMessage(event({ type: 'session.created', session: {} }))).toEqual({ sessionReady: true })
    expect(await parseLiveMessage(event({ type: 'session.updated', session: {} }))).toEqual({ sessionReady: true })
    expect(await parseLiveMessage(event({ type: 'session.closed' }))).toEqual({ closed: true })
  })

  it('reads an error event', async () => {
    const parsed = await parseLiveMessage(
      event({ type: 'error', error: { type: 'invalid_request_error', code: 'bad_audio', message: 'nope' } }),
    )
    expect(parsed).toEqual({ error: { code: 'bad_audio', message: 'nope' } })
  })

  it('drops translated audio and unknown events', async () => {
    expect(await parseLiveMessage(event({ type: 'session.output_audio.delta', delta: 'AAAA' }))).toBeNull()
    expect(await parseLiveMessage(event({ type: 'something.new' }))).toBeNull()
  })

  it('ignores what is not JSON, and what is not text', async () => {
    expect(await parseLiveMessage('not json')).toBeNull()
    expect(await parseLiveMessage(42)).toBeNull()
  })

  it('decodes an ArrayBuffer event', async () => {
    const bytes = new TextEncoder().encode(event({ type: 'session.input_transcript.delta', delta: 'Hi' }))
    expect(await parseLiveMessage(bytes.buffer)).toEqual({ inputText: 'Hi' })
  })
})
