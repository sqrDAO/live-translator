/**
 * Live session transport.
 *
 * Owns everything about the two OpenAI translation sessions and nothing
 * about what their events mean: the `createChannel` seam, the shared audio
 * track, token minting, `session.closed` rotation, per-target backoff,
 * ordered decoding and close reporting. The engine consumes parsed text
 * events and target status; it never touches a connection.
 *
 * The connections are WebRTC (`webrtc.ts`) behind a WebSocket-shaped
 * surface, so the reconnect rules below, written and proven against Gemini
 * Live sockets, carry over unchanged. Gemini's resumption handles have no
 * counterpart: a reconnect is a fresh translation session.
 *
 * PROTOCOL CAVEAT (ADR-001): the message shape and the model name are
 * verified per deployment, never assumed from the pinned version. If a fact
 * in the README disagrees with what the API does when probed, the API wins.
 */

import type { LangTag, LanguagePair } from '../lang/types.js'
import { assertLanguagePair } from '../lang/types.js'
import { PcmTrackFeed, type AudioFeed } from '../audio/track-feed.js'
import { parseLiveMessage, type TranscriptMessage } from '../openai/frames.js'
import {
  isPublicationMoved,
  type FeedDeathReason,
  type MintToken,
  type TokenGrant,
} from '../sink.js'
import { createWebRtcChannel, type CreateRealtimeChannel, type RealtimeChannel } from './webrtc.js'

/**
 * Reconnect backoff (caption-publisher-reconnect): 1 s doubling to 16 s,
 * five attempts per target, ~31 s of trying before the feed is left in the
 * state it last reported rather than looping against a dead endpoint. Sized
 * against Gemini Live, whose connections rotated every ~10 minutes; OpenAI
 * does not document a translation session's maximum length, so a rehearsal
 * should measure it (ADR-001).
 */
export const RECONNECT_BASE_DELAY_MS = 1_000
export const RECONNECT_MAX_ATTEMPTS = 5

export interface SocketCloseInfo {
  target: LangTag
  code?: number
  reason?: string
}

export interface LiveSessionManagerOptions<G extends TokenGrant = TokenGrant> {
  pair: LanguagePair
  /** Re-minted on every reconnect, and at start for any target without a grant. */
  mintToken: MintToken<G>
  /**
   * Defaults to a WebRTC connection (`webrtc.ts`). Injectable so a test can
   * exercise the live-to-disconnected transition against a stub channel
   * instead of a real translation session, which needs external credentials
   * and network access no test environment has.
   */
  createChannel?: CreateRealtimeChannel
  /** Where `sendAudio` chunks go; defaults to a `PcmTrackFeed`. */
  audio?: AudioFeed
  /** May this feed still reconnect? A lapsed authority ends reconnection. */
  authorityValid: () => boolean
  /** After a re-mint: the same authority (`'renewed'`), or the room moved on (`'moved'`). */
  adoptRenewal: (grant: G) => 'renewed' | 'moved'
  /**
   * A transcript delta. `receivedAt` was stamped at the socket boundary,
   * before the Blob decode and the lane wait. Lifecycle and error events are
   * the manager's and never reach here.
   */
  onMessage: (target: LangTag, message: TranscriptMessage, receivedAt: number) => void
  /** A reconnect succeeded in opening a socket for `target`. */
  onReconnected: (target: LangTag) => void
  /** A socket error. One failed direction is a degraded feed, not a dead one. */
  onSocketError: (target: LangTag) => void
  /**
   * Every close the *server* or network initiated, with the wire code/reason
   * when the browser supplies one — the evidence trail for outages that
   * otherwise end as anecdotes ("restarted the browser and it came back").
   * Deliberate teardowns (stop, a reconnect replacing its predecessor) are
   * detached first and never report.
   */
  onSocketClose: (info: SocketCloseInfo) => void
  /**
   * Fires at most once per `start()`, when the feed is dead and every
   * reconnect path is spent or refused. For `'moved'` the manager has already
   * torn its sockets down; the engine tears down the rest.
   */
  onDead: (reason: FeedDeathReason) => void
  /** A transient failure worth surfacing: a mint that threw, a frame that could not be handled. */
  onFailure: (error: Error) => void
  /**
   * A server `error` event. Most are recoverable and the session stays open,
   * so they are diagnostics, not failures; a session that does not survive
   * one closes, and the close takes the failure path. Defaults to
   * `console.warn`.
   */
  onSessionError?: (info: SessionErrorInfo) => void
}

interface LiveSession {
  socket: RealtimeChannel
  target: LangTag
  open: boolean
  /** Settles the `openSession` promise; idempotent. */
  settle: () => void
}

/** A server `error` event: reported for diagnostics, not as a failure. */
export interface SessionErrorInfo {
  target: LangTag
  code?: string
  message: string
}

/**
 * The manager's lifecycle, as one value. `idle` before the first `start()`,
 * `running` between `start()` and `stop()`, `stopped` after `stop()`, and
 * `moved` after a renewal found the room someone else's. Only `running`
 * reconnects, rotates or delivers messages; a `start()` from any other phase
 * begins a fresh run with a fresh reconnect budget.
 *
 * This replaces a `stopped` boolean beside a `reconnectsCancelled` flag, which
 * were only ever set together and so could only drift apart by mistake.
 */
export type SessionManagerPhase = 'idle' | 'running' | 'stopped' | 'moved'

interface ReconnectState {
  attempts: number
  timer: ReturnType<typeof setTimeout> | null
}

export class LiveSessionManager<G extends TokenGrant = TokenGrant> {
  private readonly pair: LanguagePair
  private readonly sessions: LiveSession[] = []
  private readonly messageLanes = new Map<LangTag, Promise<void>>()
  /**
   * Per-target reconnect bookkeeping. `attempts` resets only on the first
   * *message* a reopened socket delivers — an `onopen` alone is not recovery,
   * because an endpoint can accept the handshake and close on the setup frame
   * (the PROTOCOL CAVEAT case), and resetting there turned the documented
   * 5-attempt bound into an unbounded ~1 Hz mint loop.
   */
  private readonly reconnects = new Map<LangTag, ReconnectState>()
  /**
   * Targets whose reconnection has given up for good. The feed is dead when
   * both are here; `deadFired` latches `onDead` to once per `start()`.
   */
  private readonly deadTargets = new Set<LangTag>()
  private deadFired = false
  private phase: SessionManagerPhase = 'idle'
  /**
   * Which `start()` owns the manager. Bumped by every `start()`, `stop()` and
   * terminal move, so an asynchronous continuation — a start's mint, a
   * reattach's mint — that settles after a newer run began can tell it is
   * stale and must not open sockets over the newer run's.
   */
  private run = 0
  private readonly audio: AudioFeed

  constructor(private readonly options: LiveSessionManagerOptions<G>) {
    assertLanguagePair(options.pair)
    this.pair = options.pair
    this.audio = options.audio ?? new PcmTrackFeed()
    for (const target of this.pair) {
      this.messageLanes.set(target, Promise.resolve())
      this.reconnects.set(target, { attempts: 0, timer: null })
    }
  }

  /** Inside the user's gesture, before any await: starts the audio track's context. */
  unlockAudioSync(): void {
    this.audio.unlockSync()
  }

  /**
   * Opens one socket per target. A target without a supplied grant is minted
   * for first; a mint that throws here rejects `start()` — there is no feed
   * to degrade yet. Resolves once every socket has opened, errored or closed.
   *
   * A start superseded by a newer `start()` or a `stop()` before its mints
   * settle resolves without opening anything, whether its mint succeeded or
   * threw: the newer run owns the sockets, and a stale grant (or a stale
   * failure) must not replace or tear them down.
   */
  async start(grants: Partial<Record<LangTag, G>> = {}): Promise<void> {
    const run = (this.run += 1)
    // A restarted manager reconnects again instead of inheriting a spent
    // counter or a cancelled ladder.
    this.phase = 'running'
    this.deadTargets.clear()
    this.deadFired = false
    for (const target of this.pair) {
      this.reconnects.get(target)!.attempts = 0
    }

    let minted: ReadonlyArray<readonly [LangTag, G]>
    try {
      minted = await Promise.all(
        this.pair.map(async (target) => {
          const grant = grants[target] ?? (await this.options.mintToken(target))
          return [target, grant] as const
        }),
      )
    } catch (cause) {
      if (!this.owns(run)) return
      throw cause
    }
    if (!this.owns(run)) return
    await Promise.all(minted.map(([target, grant]) => this.openSession(target, grant)))
  }

  /** Detaches every socket and cancels every pending reconnect. */
  stop(): void {
    this.run += 1
    this.phase = 'stopped'
    // A pending reconnect must not outlive the operator's stop: a released
    // authority means another publisher may hold the room.
    this.cancelReconnects()
    this.detachSessions()
    // The shared track's audio context goes with the feed: a host builds a
    // new engine per run, and iOS caps the contexts a page may hold. The next
    // `unlockAudioSync()` or `start()` builds a fresh one.
    this.audio.close()
  }

  /**
   * Feeds one base64 PCM16 chunk to the shared track every session sends.
   * Pushed whether or not a session is open, so a reconnecting session joins
   * a stream that never stopped.
   */
  sendAudio(base64Pcm16: string): void {
    if (this.stopped) return
    this.audio.push(base64Pcm16)
  }

  /** Where the manager is in its lifecycle. */
  get currentPhase(): SessionManagerPhase {
    return this.phase
  }

  /** Anything but `running`: no reconnect, rotation or message is acted on. */
  private get stopped(): boolean {
    return this.phase !== 'running'
  }

  /** `run` is still the live run: running, and not superseded since. */
  private owns(run: number): boolean {
    return !this.stopped && run === this.run
  }

  /** How many targets currently have an open socket. */
  get openCount(): number {
    return this.sessions.filter((s) => s.open).length
  }

  isOpen(target: LangTag): boolean {
    return this.sessions.some((s) => s.target === target && s.open)
  }

  /**
   * The one socket-teardown ritual (three divergent copies once invited the
   * next close-race bug). Detached means `onclose` is nulled, so a closing
   * predecessor can never schedule a reconnect for its target.
   */
  private detachSessions(target?: LangTag): void {
    for (const session of this.sessions) {
      if (target && session.target !== target) continue
      session.open = false
      session.socket.onclose = null
      try {
        session.socket.close()
      } catch {
        // Already closing.
      }
      // With its handlers detached, a channel still connecting would never
      // settle `openSession`, and `start()` (or a reconnect) would await it
      // forever. A WebRTC connect is seconds long, so a Stop tapped right
      // after Start lands in exactly that window.
      session.settle()
    }
    const keep = target ? this.sessions.filter((s) => s.target !== target) : []
    this.sessions.length = 0
    this.sessions.push(...keep)
  }

  private openSession(target: LangTag, grant: G): Promise<void> {
    return new Promise((resolve) => {
      // At most one socket per target: a predecessor still in the list (a
      // reconnect racing a slow close) is detached first.
      this.detachSessions(target)

      const createChannel = this.options.createChannel ?? createWebRtcChannel
      // The session config was pinned into the client secret at mint time;
      // nothing is sent on open. `grant.sessionConfig` is for diagnostics.
      const socket = createChannel({ token: grant.token, track: this.audio.track() })
      const session: LiveSession = { socket, target, open: false, settle: resolve }
      this.sessions.push(session)

      socket.onopen = () => {
        session.open = true
        // Deliberately NOT the end of the outage: `attempts` resets on the
        // first *transcript* (see `handleMessage`), because an endpoint can
        // accept the connection and close it straight away, and treating the
        // open as recovery unbounded the reconnect loop.
        resolve()
      }

      socket.onmessage = (event: { data: unknown }) => {
        // Stamped here, not in `handleMessage`. `parseLiveMessage` may await
        // a `Blob.text()`, and the frame then waits behind this lane; reading
        // the clock after both charges our own decode and queueing to
        // "network and model", the figure the latency panel argues about.
        const receivedAt = Date.now()
        // Blob decoding is asynchronous. Keep each socket's frames in order so
        // a later string frame cannot overtake an earlier Blob frame.
        const lane = this.messageLanes.get(target) ?? Promise.resolve()
        this.messageLanes.set(
          target,
          lane
            .then(() => this.handleMessage(target, event.data, receivedAt))
            .catch((cause) => this.options.onFailure(asError(cause))),
        )
      }

      socket.onerror = () => {
        session.open = false
        // One failed direction is a degraded feed, not a dead one: the other
        // language keeps publishing.
        this.options.onSocketError(target)
        resolve()
      }

      socket.onclose = (event?: { code?: number; reason?: string }) => {
        // A socket that closes without ever opening or erroring must still
        // settle the promise, or `start()`/`reattach` await forever — a gap
        // only constructible through the `createSocket` seam today, and a
        // one-line insurance against it (duplicate resolutions are no-ops).
        resolve()
        session.open = false
        if (this.stopped) return
        // Only closes that reach here are the server's or the network's:
        // deliberate teardowns null this handler first (`detachSessions`).
        this.options.onSocketClose({
          target,
          ...(typeof event?.code === 'number' ? { code: event.code } : {}),
          ...(event?.reason ? { reason: event.reason } : {}),
        })
        this.scheduleReconnect(target)
      }
    })
  }

  // -------------------------------------------------------------------------
  // Reconnect — caption-publisher-reconnect
  // -------------------------------------------------------------------------

  /**
   * An announced rotation, NOT a failure (caption-session-survives-90-minutes).
   * The server ending a session (`session.closed`; Gemini's `goAway` before
   * it) is routine, so it must not spend the reconnect budget: routed
   * through `scheduleReconnect`
   * it incremented `attempts`, which resets only on a delivered *message*, so
   * a feed carrying no transcript frames (a break, or the model correctly
   * emitting nothing against the silence stream) walked the ladder to the
   * ceiling and declared itself dead after ~50 minutes with both sockets
   * healthy. It also backed the rotation off 1s→2s→4s→8s→16s, the opposite of
   * reconnecting "on our own clock".
   *
   * Reconnects immediately and leaves `attempts` alone: a rotation says
   * nothing about whether the endpoint is failing.
   */
  private rotateSession(target: LangTag): void {
    if (this.stopped) return
    const state = this.reconnects.get(target)!
    // A backed-off reconnect already in flight is recovering from a real
    // failure; it owns this target and its ladder.
    if (state.timer) return
    // The same authority check the failure path makes: a lapsed authority is
    // not ours to renew silently, however routine the rotation.
    if (!this.options.authorityValid()) {
      this.noteTargetDead(target, 'authority-lapsed')
      return
    }
    // The announced close is no longer a *failure* — but it is still a close,
    // and the derivation must see it. Nulling the handler outright hid it:
    // `session.open` stayed true through the mint (and through the whole
    // backoff ladder if the mint failed), so `openCount` reported both
    // directions up and the heartbeat published `live` for a feed with one
    // dead session. Replace the handler instead of removing it: mark the
    // socket down and report it, but never re-enter the failure path.
    for (const session of this.sessions) {
      if (session.target !== target) continue
      session.socket.onclose = (event?: { code?: number; reason?: string }) => {
        session.open = false
        if (this.stopped) return
        this.options.onSocketClose({
          target,
          ...(typeof event?.code === 'number' ? { code: event.code } : {}),
          ...(event?.reason ? { reason: event.reason } : {}),
        })
      }
    }
    void this.reattach(target)
  }

  private scheduleReconnect(target: LangTag): void {
    if (this.stopped) return
    const state = this.reconnects.get(target)!
    if (state.timer) return
    // Bounded: past the ceiling the feed stays in the state it last reported
    // rather than looping against a dead endpoint.
    if (state.attempts >= RECONNECT_MAX_ATTEMPTS) {
      this.noteTargetDead(target, 'exhausted')
      return
    }
    // A lapsed authority is not ours to renew silently — another publisher
    // may be about to take the room. Reconnection ends with the authority.
    // The sink answers this; it must fail CLOSED on anything it cannot parse,
    // where a hand-rolled `Date.parse(...) <= now` on NaN once read a
    // malformed lease as never-expiring.
    if (!this.options.authorityValid()) {
      this.noteTargetDead(target, 'authority-lapsed')
      return
    }

    const delay = RECONNECT_BASE_DELAY_MS * 2 ** state.attempts
    state.attempts += 1
    state.timer = setTimeout(() => {
      state.timer = null
      void this.reattach(target)
    }, delay)
  }

  /**
   * One target's reconnection has given up. The feed is dead when both have —
   * a single dead direction is the standing `degraded` state, still owned by
   * the surviving socket. Fired at most once per `start()`, with the reason
   * the *last* target died for.
   */
  private noteTargetDead(target: LangTag, reason: FeedDeathReason): void {
    this.deadTargets.add(target)
    if (this.deadTargets.size < this.pair.length || this.deadFired || this.stopped) return
    this.deadFired = true
    this.options.onDead(reason)
  }

  /**
   * The terminal outage: the room is no longer this feed's to publish into
   * (a force-release, a changed projection, or another publisher holding the
   * authority). The sockets end here and the engine tears down the rest on
   * `onDead('moved')` — the first version ended only the sockets, so the
   * heartbeat kept writing under a stale authority the store refused, firing
   * an error banner every 4 s for the rest of the session.
   */
  private terminate(): void {
    this.run += 1
    this.phase = 'moved'
    this.cancelReconnects()
    this.detachSessions()
    this.audio.close()
    // 'moved' is the one death an automatic restart must never answer: the
    // room is legitimately someone else's now.
    if (!this.deadFired) {
      this.deadFired = true
      this.options.onDead('moved')
    }
  }

  private async reattach(target: LangTag): Promise<void> {
    if (this.stopped) return
    // A stop() and a fresh start() can both land while the mint is out; the
    // grant then belongs to a run that no longer exists.
    const run = this.run
    try {
      // A fresh mint every time: a client secret is short-lived, and the one
      // the dead session was opened with may have expired.
      const minted = await this.options.mintToken(target)
      if (!this.owns(run)) return

      if (this.options.adoptRenewal(minted) === 'moved') {
        // The room moved on while we were away. Publishing over it is
        // exactly what the host's store would refuse; the host's
        // `adoptRenewal` has already released whatever the mint took.
        this.terminate()
        return
      }

      await this.openSession(target, minted)
      if (!this.owns(run)) return
      if (this.isOpen(target)) this.options.onReconnected(target)
      // Not open: the new socket's own `onclose` has already scheduled the
      // next backed-off attempt.
    } catch (cause) {
      if (!this.owns(run)) return
      // Another publisher holding the room is not a transient fault: retrying
      // mints against their authority up to the ceiling, with an error banner
      // per attempt, while our surviving socket publishes writes the store
      // refuses. It is the same terminal state as the 'moved' branch.
      if (isPublicationMoved(cause)) {
        this.terminate()
        return
      }
      this.options.onFailure(asError(cause))
      this.scheduleReconnect(target)
    }
  }

  private cancelReconnects(): void {
    // Callers leave `running` first, so no timer can be re-armed behind this:
    // every scheduling path checks the phase. Leaving `attempts` alone keeps
    // the counter's one meaning; `start()` resets it.
    for (const state of this.reconnects.values()) {
      if (state.timer) clearTimeout(state.timer)
      state.timer = null
    }
  }

  private async handleMessage(target: LangTag, data: unknown, receivedAt: number): Promise<void> {
    const parsed = await parseLiveMessage(data)
    if (!parsed || this.stopped) return
    switch (parsed.kind) {
      case 'ready':
        // Handled above the attempts reset: `session.created` arrives right
        // after the connection opens, and treating it as "the outage is over"
        // would re-open the unbounded-loop gap the reset guards against.
        return
      case 'error': {
        // Most are recoverable and the session stays open; if it does not, its
        // close takes the failure path. Not `onFailure`: a host banners those,
        // and a repeated recoverable notice would read as a broken feed while
        // captions are still publishing.
        const info: SessionErrorInfo = { target, ...parsed.error }
        if (this.options.onSessionError) this.options.onSessionError(info)
        else console.warn('[live-translate] session error', info)
        return
      }
      case 'closed':
        // The server finished this session. Reconnect on our own clock rather
        // than waiting out the close plus backoff with the feed degraded.
        this.rotateSession(target)
        return
      case 'input':
      case 'output':
        // THIS is the end of an outage: transcript text, not a handshake. An
        // endpoint that accepts the connection and closes it at once never
        // gets here, so its reconnects stay bounded at the attempt ceiling.
        this.reconnects.get(target)!.attempts = 0
        this.options.onMessage(target, parsed, receivedAt)
        return
      default:
        return parsed satisfies never
    }
  }
}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause))
}
