/**
 * Test doubles shared across the suite. No network, no credentials, no
 * emulator: a stub channel behind the `createChannel` seam, a recording audio
 * feed, a recording sink, and helpers that build an engine driven entirely by
 * the test.
 */

import type { AudioFeed } from '../../src/audio/track-feed'

import { vi } from 'vitest'

import { enVi } from '../../src/lang/en-vi'
import { IDLE_FINALIZE_MS, IDLE_POLL_INTERVAL_MS, LiveTranslateEngine, type EngineOptions } from '../../src/engine'
import type {
  CaptionSink,
  FeedStatus,
  MintToken,
  PublishableUtterance,
  TokenGrant,
} from '../../src/sink'

/**
 * A realtime channel the test drives by hand. Stands in for a real OpenAI
 * translation session over WebRTC, which needs credentials and network
 * access no test environment has. Named for the socket surface it mimics.
 */
export class StubSocket {
  static readonly OPEN = 1
  static instances: StubSocket[] = []

  /** The client secret it was opened with. */
  readonly token: string
  readonly sent: string[] = []
  readyState = 0
  closed = false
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

  /** Accepts the handshake: sets readyState and fires `onopen`. */
  open(): void {
    this.readyState = StubSocket.OPEN
    this.onopen?.()
  }

  /**
   * Delivers one event as a JSON string, the shape the data channel gives
   * us. An array is delivered as one event per element, in order.
   */
  receive(payload: unknown): void {
    for (const event of Array.isArray(payload) ? payload : [payload]) {
      this.onmessage?.({ data: JSON.stringify(event) })
    }
  }

  close(event?: { code?: number; reason?: string }): void {
    this.readyState = 3
    this.closed = true
    this.onclose?.(event)
  }

  static reset(): void {
    StubSocket.instances.length = 0
  }
}

export interface RecordedPublish {
  utterance: PublishableUtterance
  final: boolean
}

/**
 * A `CaptionSink` that records every call. In-memory, no cloud anything — the
 * proof the port carries no store with it.
 */
export class RecordingSink implements CaptionSink {
  readonly published: RecordedPublish[] = []
  readonly retracted: string[] = []
  readonly statuses: FeedStatus[] = []
  prepared = 0

  /** Set false to model a store that refuses a write (a lapsed authority). */
  acceptWrites = true
  /** Set false to model a lapsed authority for the reconnect stop-condition. */
  authority = true
  /** What `adoptRenewal` answers; default `'renewed'`. */
  renewal: 'renewed' | 'moved' = 'renewed'

  async prepare(): Promise<void> {
    this.prepared += 1
  }

  async publish(utterance: PublishableUtterance, final: boolean): Promise<boolean> {
    this.published.push({ utterance: { ...utterance }, final })
    return this.acceptWrites
  }

  async retract(utteranceId: string): Promise<void> {
    this.retracted.push(utteranceId)
  }

  async publishStatus(status: FeedStatus): Promise<void> {
    this.statuses.push(status)
  }

  authorityValid(): boolean {
    return this.authority
  }

  adoptRenewal(): 'renewed' | 'moved' {
    return this.renewal
  }

  finals(): RecordedPublish[] {
    return this.published.filter((p) => p.final)
  }

  partials(): RecordedPublish[] {
    return this.published.filter((p) => !p.final)
  }
}

/** An `AudioFeed` that records what it was given; there is no audio stack here. */
export class RecordingAudioFeed implements AudioFeed {
  readonly pushed: string[] = []
  unlocked = 0
  unlockSync(): void {
    this.unlocked += 1
  }
  track(): MediaStreamTrack | null {
    return null
  }
  push(base64Pcm16: string): void {
    this.pushed.push(base64Pcm16)
  }
  closed = 0
  close(): void {
    this.closed += 1
  }
}

export interface Harness {
  engine: LiveTranslateEngine
  audio: RecordingAudioFeed
  sink: RecordingSink
  errors: Error[]
  mint: MintToken & { calls: string[] }
}

/** A `mintToken` that returns a distinct token per call, recording targets. */
export function recordingMint(sessionConfig: Record<string, unknown> = {}): MintToken & { calls: string[] } {
  const calls: string[] = []
  const mint: MintToken & { calls: string[] } = Object.assign(
    async (target: string): Promise<TokenGrant> => {
      calls.push(target)
      return { token: `token-${target}-${calls.length}`, sessionConfig }
    },
    { calls },
  )
  return mint
}

/**
 * Builds an engine wired to a `RecordingSink` and `StubSocket`s, with the
 * bundled EN/VI pack unless another is passed. Does not start it.
 */
export function makeHarness(overrides: Partial<EngineOptions> = {}): Harness {
  const sink = new RecordingSink()
  const errors: Error[] = []
  const mint = recordingMint()
  const audio = new RecordingAudioFeed()
  const engine = new LiveTranslateEngine({
    languages: enVi,
    sink,
    mintToken: mint,
    createChannel: ({ token }) => new StubSocket(token),
    audioFeed: audio,
    onError: (error) => errors.push(error),
    ...overrides,
  })
  return { engine, audio, sink, errors, mint }
}

/**
 * Starts an engine and opens its two stub sockets. Returns them as
 * `[vi, en]` — the pair is `['en','vi']` (English first, so the pinned
 * instruction reads "English/Vietnamese"), so the sockets are found by their
 * token rather than by open order. `microphone: false` — the test feeds
 * `pushAudio` itself.
 */
export async function start(
  engine: LiveTranslateEngine,
  grants?: Record<string, TokenGrant>,
): Promise<[StubSocket, StubSocket]> {
  const starting = engine.start({ microphone: false, ...(grants ? { grants } : {}) })
  await flush()
  const fresh = StubSocket.instances.slice(-2)
  for (const socket of fresh) socket.open()
  await starting
  const vi = fresh.find((s) => s.token.includes('-vi'))!
  const en = fresh.find((s) => s.token.includes('-en'))!
  return [vi, en]
}

/**
 * The events for an input transcript delta, a translation delta, or both,
 * in that order. OpenAI sends them as separate events; `StubSocket.receive`
 * delivers the array one event at a time.
 */
export function liveMessage(input: string, output: string): Array<Record<string, unknown>> {
  return [
    ...(input ? [{ type: 'session.input_transcript.delta', delta: input }] : []),
    ...(output ? [{ type: 'session.output_transcript.delta', delta: output }] : []),
  ]
}

/**
 * Ends the open turns the only way the protocol does: by going idle. Needs
 * fake timers, installed before the engine started.
 */
export async function retire(): Promise<void> {
  await vi.advanceTimersByTimeAsync(IDLE_FINALIZE_MS + IDLE_POLL_INTERVAL_MS)
  await flush()
}

/** Drains queued microtasks without advancing any timer. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve()
}
