import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  CONNECT_TIMEOUT_MS,
  DISCONNECTED_GRACE_MS,
  EVENTS_CHANNEL,
  TRANSLATION_CALLS_ENDPOINT,
  WebRtcTranslationChannel,
} from '../src/session/webrtc'

/** The slice of RTCPeerConnection the channel uses, driven by the test. */
class FakePeer {
  static last: FakePeer | null = null
  connectionState: RTCPeerConnectionState = 'new'
  onconnectionstatechange: (() => void) | null = null
  closed = false
  remote: { type: string; sdp: string } | null = null
  readonly dataChannel = {
    label: '',
    readyState: 'connecting' as RTCDataChannelState,
    onopen: null as (() => void) | null,
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onclose: null as (() => void) | null,
    sent: [] as string[],
    send(data: string) {
      this.sent.push(data)
    },
    close() {
      this.readyState = 'closed'
    },
  }

  constructor() {
    FakePeer.last = this
  }
  addTrack() {}
  addTransceiver() {}
  createDataChannel(label: string) {
    this.dataChannel.label = label
    return this.dataChannel
  }
  async createOffer() {
    return { type: 'offer', sdp: 'v=0 offer' }
  }
  async setLocalDescription() {}
  async setRemoteDescription(description: { type: string; sdp: string }) {
    this.remote = description
  }
  close() {
    this.closed = true
  }
  /** The data channel opens: the session is connected. */
  open() {
    this.dataChannel.readyState = 'open'
    this.dataChannel.onopen?.()
  }
  setState(state: RTCPeerConnectionState) {
    this.connectionState = state
    this.onconnectionstatechange?.()
  }
}

type Init = { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }

function answering(): { fetch: typeof fetch; calls: Array<{ url: string; init: Init }> } {
  const calls: Array<{ url: string; init: Init }> = []
  const fetchStub = (async (url: string, init: Init) => {
    calls.push({ url, init })
    return { ok: true, status: 201, text: async () => 'v=0 answer' }
  }) as unknown as typeof fetch
  return { fetch: fetchStub, calls }
}

/** A fetch that never answers until its signal aborts. */
function hanging(): { fetch: typeof fetch; aborted: () => boolean } {
  let signal: AbortSignal | null = null
  const fetchStub = ((_url: string, init: Init) => {
    signal = init.signal
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')))
    })
  }) as unknown as typeof fetch
  return { fetch: fetchStub, aborted: () => Boolean((signal as AbortSignal | null)?.aborted) }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve()
}

function observe(channel: WebRtcTranslationChannel) {
  const log = { opened: 0, errors: 0, closes: [] as Array<{ code?: number; reason?: string } | undefined> }
  channel.onopen = () => (log.opened += 1)
  channel.onerror = () => (log.errors += 1)
  channel.onclose = (event) => log.closes.push(event)
  return log
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('RTCPeerConnection', FakePeer)
  vi.stubGlobal('MediaStream', class {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  FakePeer.last = null
})

describe('the SDP exchange', () => {
  it('posts the offer with the client secret and applies the answer', async () => {
    const { fetch, calls } = answering()
    const channel = new WebRtcTranslationChannel({ token: 'ek_1', track: null }, fetch)
    const log = observe(channel)
    await flush()
    const peer = FakePeer.last!
    expect(peer.dataChannel.label).toBe(EVENTS_CHANNEL)
    expect(calls[0]!.url).toBe(TRANSLATION_CALLS_ENDPOINT)
    expect(calls[0]!.init.headers).toEqual({ authorization: 'Bearer ek_1', 'content-type': 'application/sdp' })
    expect(calls[0]!.init.body).toBe('v=0 offer')
    expect(peer.remote).toEqual({ type: 'answer', sdp: 'v=0 answer' })

    peer.open()
    expect(log.opened).toBe(1)
    expect(channel.readyState).toBe(1)
  })
})

describe('a connect that never completes', () => {
  it('fails after the connect timeout and abandons the POST', async () => {
    const { fetch, aborted } = hanging()
    const channel = new WebRtcTranslationChannel({ token: 'ek_1', track: null }, fetch)
    const log = observe(channel)
    await flush()
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 1)
    expect(log.closes).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(log.errors).toBe(1)
    expect(log.closes).toEqual([{ code: 1006, reason: 'connect timeout' }])
    expect(aborted()).toBe(true)
    expect(FakePeer.last!.closed).toBe(true)
  })

  it('does not time out once the data channel has opened', async () => {
    const channel = new WebRtcTranslationChannel({ token: 'ek_1', track: null }, answering().fetch)
    const log = observe(channel)
    await flush()
    FakePeer.last!.open()
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS * 2)
    expect(log.closes).toEqual([])
  })
})

describe('a dropped peer connection', () => {
  async function connected() {
    const channel = new WebRtcTranslationChannel({ token: 'ek_1', track: null }, answering().fetch)
    const log = observe(channel)
    await flush()
    FakePeer.last!.open()
    FakePeer.last!.setState('connected')
    return { channel, log, peer: FakePeer.last! }
  }

  it('closes a connection that stays disconnected past the grace period', async () => {
    const { log, peer } = await connected()
    peer.setState('disconnected')
    await vi.advanceTimersByTimeAsync(DISCONNECTED_GRACE_MS - 1)
    expect(log.closes).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(log.closes).toEqual([{ code: 1006, reason: 'peer connection disconnected' }])
  })

  it('keeps a connection that recovers within the grace period', async () => {
    const { log, peer } = await connected()
    peer.setState('disconnected')
    await vi.advanceTimersByTimeAsync(DISCONNECTED_GRACE_MS / 2)
    peer.setState('connected')
    await vi.advanceTimersByTimeAsync(DISCONNECTED_GRACE_MS * 2)
    expect(log.closes).toEqual([])
  })

  it('closes at once on failed', async () => {
    const { log, peer } = await connected()
    peer.setState('failed')
    expect(log.closes).toEqual([{ code: 1006, reason: 'peer connection failed' }])
  })

  it('reports one close, however many paths lead to it', async () => {
    const { channel, log, peer } = await connected()
    peer.setState('disconnected')
    channel.close()
    peer.setState('failed')
    await vi.advanceTimersByTimeAsync(DISCONNECTED_GRACE_MS * 2)
    expect(log.closes).toHaveLength(1)
  })
})
