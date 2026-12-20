/**
 * The reference host's own suite. Runs with no key, no network, no browser:
 * the engine is driven through a stub channel exactly as the package's own
 * tests drive it, and the in-memory sink is asserted directly.
 *
 * This is the proof the boundary is real — a host can be exercised end to end
 * without an OpenAI credential.
 */

import { afterEach, beforeEach, describe, expect, it, vi as vitest } from 'vitest'

import { LiveTranslateEngine, type AudioFeed, type TokenGrant } from '@sqrdao/live-translate'
import { enVi } from '@sqrdao/live-translate/lang/en-vi'

import { MemorySink } from '../src/memory-sink'

class StubSocket {
  static readonly OPEN = 1
  static instances: StubSocket[] = []
  readonly token: string
  readonly sent: string[] = []
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: ((event?: { code?: number; reason?: string }) => void) | null = null
  constructor(token: string) {
    this.token = token
    StubSocket.instances.push(this)
  }
  send(data: string): void {
    this.sent.push(data)
  }
  open(): void {
    this.readyState = StubSocket.OPEN
    this.onopen?.()
  }
  receive(events: unknown[]): void {
    for (const event of events) this.onmessage?.({ data: JSON.stringify(event) })
  }
  close(): void {
    this.readyState = 3
    this.onclose?.()
  }
}

const flush = async () => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve()
}

/** No audio stack in Node; the engine's audio goes nowhere. */
const silentFeed: AudioFeed = { unlockSync() {}, track: () => null, push() {}, close() {} }

beforeEach(() => {
  vitest.useFakeTimers()
})

afterEach(() => {
  StubSocket.instances.length = 0
  vitest.useRealTimers()
})

async function startEngine(sink: MemorySink) {
  const mint = async (target: string): Promise<TokenGrant> => ({ token: `token-${target}`, sessionConfig: {} })
  const engine = new LiveTranslateEngine({
    languages: enVi,
    sink,
    mintToken: mint,
    createChannel: ({ token }) => new StubSocket(token),
    audioFeed: silentFeed,
    onError: (error) => {
      throw error
    },
  })
  const starting = engine.start({ microphone: false })
  await flush()
  for (const socket of StubSocket.instances) socket.open()
  await starting
  const vi = StubSocket.instances.find((s) => s.token.includes('-vi'))!
  const en = StubSocket.instances.find((s) => s.token.includes('-en'))!
  return { engine, vi, en }
}

/** A source delta and, when given, a translation delta, as OpenAI sends them. */
function frame(input: string, output?: string) {
  return [
    { type: 'session.input_transcript.delta', delta: input },
    ...(output ? [{ type: 'session.output_transcript.delta', delta: output }] : []),
  ]
}

describe('the memory host, end to end, with no credential', () => {
  it('renders a merged bilingual utterance into the in-memory sink', async () => {
    const sink = new MemorySink()
    const { engine, vi, en } = await startEngine(sink)

    vi.receive(frame('Hello', 'Xin chào'))
    await flush()
    en.receive(frame('Hello'))
    await flush()
    // No turn-complete event in this protocol: the turn ends by going idle.
    // The idle threshold is internal (1.5 s, checked every 0.25 s); a host
    // only knows it is well under the 10 s utterance cap, so wait 5 s.
    await vitest.advanceTimersByTimeAsync(5_000)
    await flush()

    const stored = [...sink.utterances.values()]
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({
      sourceLang: 'en',
      original: 'Hello',
      translated: 'Xin chào',
      final: true,
    })
    await engine.stop()
  })

  it('reports the feed live on start and closed on stop', async () => {
    const statuses: string[] = []
    const sink = new MemorySink({ onStatus: (s) => statuses.push(s) })
    const { engine } = await startEngine(sink)
    await flush()
    expect(sink.status).toBe('live')
    await engine.stop()
    expect(statuses.at(-1)).toBe('closed')
  })

  it('starts each publication from an empty surface', async () => {
    const sink = new MemorySink()
    await sink.publish(
      { utteranceId: 'stale', sourceLang: 'en', original: 'old', translated: 'cũ', startedAt: 0, updatedAt: 0 },
      true,
    )
    expect(sink.utterances.size).toBe(1)
    const { engine } = await startEngine(sink)
    expect(sink.utterances.size).toBe(0)
    await engine.stop()
  })
})
