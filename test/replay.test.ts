import { afterEach, describe, expect, it, vi } from 'vitest'

import { replay } from './support/replay'

afterEach(() => {
  vi.useRealTimers()
})

describe('frame replay from authored fixtures', () => {
  it('accumulates incremental deltas into one sentence, not three', async () => {
    const { sink } = await replay('delta-accumulation.jsonl')
    const finals = sink.finals()
    expect(finals).toHaveLength(1)
    expect(finals[0]!.utterance).toMatchObject({
      sourceLang: 'en',
      original: 'Hello everyone, and welcome to the annual forum.',
      translated: 'Xin chào mọi người, và chào mừng đến diễn đàn thường niên.',
    })
  })

  it('labels a flipped session by its transcript, not by echo inference', async () => {
    const { sink } = await replay('direction-flip.jsonl')
    const finals = sink.finals()
    expect(finals).toHaveLength(1)
    expect(finals[0]!.utterance).toMatchObject({
      sourceLang: 'vi',
      original: 'vào đấy đấy.',
      translated: "That's it.",
    })
  })

  it('publishes one utterance per idle gap, the only turn boundary there is', async () => {
    const { sink } = await replay('idle-retirement.jsonl')
    const translations = sink.finals().map((p) => p.utterance.translated)
    expect(translations).toEqual(['Câu không', 'Câu một'])
  })

  it('caps a gapless run at three sentences', async () => {
    const { sink } = await replay('sentence-cap.jsonl')
    const finals = sink.finals()
    expect(finals).toHaveLength(1)
    expect(finals[0]!.utterance.original).toBe('Câu một. Câu hai. Câu ba.')
  })

  it('rotates on session.closed and keeps publishing from the replacement', async () => {
    const { sink, socketCount } = await replay('session-closed-rotation.jsonl')
    expect(socketCount).toBe(3)
    expect(sink.finals().map((p) => p.utterance.translated)).toEqual(['Xin chào'])
  })

  it('stays bounded when every reconnect closes on the setup frame', async () => {
    // vi drops and each reconnect is accepted then closed with no transcript.
    // Five attempts, no more: one initial pair + five vi reconnect sockets.
    const { socketCount } = await replay('setup-frame-close.jsonl')
    expect(socketCount).toBeLessThanOrEqual(2 + 5)
  })
})
