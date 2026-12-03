import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MAX_QUEUED_S, PcmTrackFeed, decodePcm16 } from '../src/audio/track-feed'
import { pcm16ToBase64 } from '../src/audio/pcm'

/** The slice of the Web Audio API the feed uses, with a hand-driven clock. */
class FakeContext {
  static instances: FakeContext[] = []
  state: 'running' | 'suspended' | 'closed' = 'running'
  currentTime = 0
  readonly started: Array<{ at: number; duration: number }> = []
  closed = false

  constructor() {
    FakeContext.instances.push(this)
  }
  createMediaStreamDestination() {
    return { stream: { getAudioTracks: () => [{ kind: 'audio' }] } }
  }
  createBuffer(_channels: number, length: number, rate: number) {
    const data = new Float32Array(length)
    return { duration: length / rate, getChannelData: () => data }
  }
  createBufferSource() {
    const started = this.started
    return {
      buffer: null as { duration: number } | null,
      connect() {},
      start(at: number) {
        started.push({ at, duration: this.buffer!.duration })
      },
    }
  }
  /** Asynchronous, as in a browser: the state changes after the call returns. */
  resume() {
    return Promise.resolve().then(() => {
      if (this.state === 'suspended') this.state = 'running'
    })
  }
  close() {
    this.closed = true
    this.state = 'closed'
    return Promise.resolve()
  }
}

/** 100 ms of 16 kHz PCM16. */
const chunk = pcm16ToBase64(new Int16Array(1_600))

beforeEach(() => {
  FakeContext.instances.length = 0
  vi.stubGlobal('AudioContext', FakeContext)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function started(): { feed: PcmTrackFeed; context: FakeContext } {
  const feed = new PcmTrackFeed()
  feed.unlockSync()
  return { feed, context: FakeContext.instances.at(-1)! }
}

describe('PcmTrackFeed scheduling', () => {
  it('plays chunks back to back, never on top of each other', () => {
    const { feed, context } = started()
    for (let i = 0; i < 3; i += 1) feed.push(chunk)
    const [a, b, c] = context.started
    expect(b!.at).toBeCloseTo(a!.at + a!.duration)
    expect(c!.at).toBeCloseTo(b!.at + b!.duration)
  })

  it('drops a burst past the queue limit instead of overlapping it', () => {
    // A stalled tab delivers ten chunks at once. Pulling the playhead back
    // scheduled chunks 6-10 over chunks 1-5; the model heard both at once.
    const { feed, context } = started()
    for (let i = 0; i < 10; i += 1) feed.push(chunk)
    const ends = context.started.map((s) => s.at + s.duration)
    for (let i = 1; i < context.started.length; i += 1) {
      expect(context.started[i]!.at).toBeGreaterThanOrEqual(ends[i - 1]! - 1e-9)
    }
    expect(context.started.length).toBeLessThan(10)
    expect(context.started.at(-1)!.at - context.currentTime).toBeLessThanOrEqual(MAX_QUEUED_S + 1e-9)
  })

  it('schedules nothing while the context is suspended, then starts clean', async () => {
    const { feed, context } = started()
    await Promise.resolve()
    context.state = 'suspended'
    for (let i = 0; i < 10; i += 1) feed.push(chunk)
    expect(context.started).toEqual([])
    // resume() was asked for; the clock has moved on by the time it runs.
    await Promise.resolve()
    expect(context.state).toBe('running')
    context.currentTime = 4
    feed.push(chunk)
    expect(context.started).toHaveLength(1)
    expect(context.started[0]!.at).toBeGreaterThanOrEqual(4)
  })

  it('closes its context, and builds a fresh one for the next run', () => {
    const { feed, context: first } = started()
    feed.close()
    expect(first.closed).toBe(true)
    feed.push(chunk) // after close: no context, nothing scheduled, no throw
    expect(first.started).toEqual([])
    expect(feed.track()).not.toBeNull()
    expect(FakeContext.instances).toHaveLength(2)
  })
})

describe('decodePcm16', () => {
  it('round-trips little-endian PCM16', () => {
    const pcm = new Int16Array([0, 16_384, -16_384, 32_767, -32_768])
    const decoded = decodePcm16(pcm16ToBase64(pcm))
    expect(Array.from(decoded)).toEqual([0, 0.5, -0.5, 32_767 / 32_768, -1])
  })
})
