/**
 * One translation session over WebRTC, behind a WebSocket-shaped surface.
 *
 * OpenAI documents WebRTC, not a WebSocket, as the browser transport for a
 * client secret: a browser cannot set the `Authorization` header a WebSocket
 * upgrade would need. Audio goes up as a media track; events come back on the
 * `oai-events` data channel.
 *
 * The session manager was written against sockets (`onopen`, `onmessage`,
 * `onerror`, `onclose`, `close()`, `readyState`), and its reconnect, rotation
 * and teardown rules are the proven part of this code. This class gives a
 * peer connection that surface, so those rules carry over unchanged and the
 * suite keeps driving them through stubs of the same shape.
 *
 * PROTOCOL CAVEAT (ADR-001): the endpoint and the SDP exchange are from
 * OpenAI's translation guide as of 2026-12-03, not from a probe.
 */

/** The SDP offer is POSTed here with the client secret as the bearer. */
export const TRANSLATION_CALLS_ENDPOINT = 'https://api.openai.com/v1/realtime/translations/calls'

/** The data channel name the server sends events on. */
export const EVENTS_CHANNEL = 'oai-events'

/** What the session manager needs from a connection: the WebSocket subset it uses. */
export interface RealtimeChannel {
  readonly readyState: number
  onopen: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: (() => void) | null
  onclose: ((event?: { code?: number; reason?: string }) => void) | null
  send(data: string): void
  close(): void
}

export interface RealtimeChannelInput {
  /** The client secret, used once, for the SDP exchange. */
  token: string
  /** The gated microphone audio, shared by both sessions; `null` sends silence. */
  track: MediaStreamTrack | null
}

export type CreateRealtimeChannel = (input: RealtimeChannelInput) => RealtimeChannel

type Fetch = typeof fetch

const CONNECTING = 0
const OPEN = 1
const CLOSED = 3

/**
 * The close code reported when the peer connection fails or the SDP exchange
 * is refused. 1006 is the WebSocket "abnormal closure" code, the nearest
 * equivalent; the HTTP status, when there is one, is in the reason.
 */
const ABNORMAL_CLOSE = 1006

/**
 * The whole connect (offer, SDP POST, ICE, data channel) must finish inside
 * this, or the channel fails. A WebSocket fails fast on a filtered network;
 * a hung POST or ICE stuck in `checking` would otherwise leave `start()`
 * waiting with the feed at `connecting` and no reconnect ever scheduled.
 */
export const CONNECT_TIMEOUT_MS = 15_000

/**
 * How long a peer connection may sit in `disconnected` before it counts as
 * closed. `disconnected` can recover on its own, and a brief Wi-Fi blip
 * should not cost a reconnect; but some browsers never move on to `failed`,
 * and a session left there is counted open while nothing gets through.
 */
export const DISCONNECTED_GRACE_MS = 5_000

export class WebRtcTranslationChannel implements RealtimeChannel {
  readyState = CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: ((event?: { code?: number; reason?: string }) => void) | null = null

  private readonly pc: RTCPeerConnection
  private readonly channel: RTCDataChannel
  private readonly abort = new AbortController()
  private connectTimer: ReturnType<typeof setTimeout> | null = null
  private disconnectedTimer: ReturnType<typeof setTimeout> | null = null

  constructor(input: RealtimeChannelInput, private readonly doFetch: Fetch = fetch.bind(globalThis)) {
    this.pc = new RTCPeerConnection()
    if (input.track) {
      this.pc.addTrack(input.track, new MediaStream([input.track]))
    } else {
      // The session needs an audio m-line either way; with no track it hears
      // silence until the host feeds audio another way.
      this.pc.addTransceiver('audio', { direction: 'sendrecv' })
    }
    // The translated speech arrives as a remote track. It is never attached
    // to an element, so nothing plays; the transcript events are the product.

    this.channel = this.pc.createDataChannel(EVENTS_CHANNEL)
    this.channel.onopen = () => {
      if (this.readyState !== CONNECTING) return
      this.clearConnectTimer()
      this.readyState = OPEN
      this.onopen?.()
    }
    this.channel.onmessage = (event) => this.onmessage?.({ data: event.data })
    this.channel.onclose = () => this.finish()

    this.pc.onconnectionstatechange = () => {
      const state = this.pc.connectionState
      if (state === 'failed') this.fail('peer connection failed')
      else if (state === 'closed') this.fail('peer connection closed')
      else if (state === 'disconnected') {
        // May recover; give it `DISCONNECTED_GRACE_MS` before calling it closed.
        this.disconnectedTimer ??= setTimeout(() => {
          this.disconnectedTimer = null
          this.fail('peer connection disconnected')
        }, DISCONNECTED_GRACE_MS)
      } else if (this.disconnectedTimer) {
        clearTimeout(this.disconnectedTimer)
        this.disconnectedTimer = null
      }
    }

    this.connectTimer = setTimeout(() => {
      this.connectTimer = null
      this.fail('connect timeout')
    }, CONNECT_TIMEOUT_MS)
    void this.negotiate(input.token)
  }

  send(data: string): void {
    if (this.readyState === OPEN && this.channel.readyState === 'open') this.channel.send(data)
  }

  close(): void {
    this.finish()
  }

  private async negotiate(token: string): Promise<void> {
    try {
      const offer = await this.pc.createOffer()
      await this.pc.setLocalDescription(offer)
      const response = await this.doFetch(TRANSLATION_CALLS_ENDPOINT, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/sdp' },
        body: offer.sdp ?? '',
        signal: this.abort.signal,
      })
      if (this.readyState === CLOSED) return
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        this.fail(`SDP exchange refused: HTTP ${response.status} ${detail.slice(0, 200)}`.trim())
        return
      }
      const sdp = await response.text()
      if (this.readyState === CLOSED) return
      await this.pc.setRemoteDescription({ type: 'answer', sdp })
    } catch (cause) {
      this.fail(cause instanceof Error ? cause.message : String(cause))
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) clearTimeout(this.connectTimer)
    this.connectTimer = null
  }

  private fail(reason: string): void {
    if (this.readyState === CLOSED) return
    this.onerror?.()
    this.finish({ code: ABNORMAL_CLOSE, reason })
  }

  /** Closes everything once, then reports it, like a socket's `onclose`. */
  private finish(event?: { code?: number; reason?: string }): void {
    if (this.readyState === CLOSED) return
    this.readyState = CLOSED
    this.clearConnectTimer()
    if (this.disconnectedTimer) clearTimeout(this.disconnectedTimer)
    this.disconnectedTimer = null
    // An SDP POST still in flight is abandoned with the channel.
    this.abort.abort()
    try {
      this.channel.close()
    } catch {
      // Already closing.
    }
    try {
      this.pc.close()
    } catch {
      // Already closed.
    }
    this.onclose?.(event)
  }
}

export const createWebRtcChannel: CreateRealtimeChannel = (input) => new WebRtcTranslationChannel(input)
