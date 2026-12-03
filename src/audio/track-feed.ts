/**
 * Turns the gated PCM16 chunks back into a media track for WebRTC.
 *
 * The capture pipeline (resample, VAD, privacy gate, 100 ms chunks) is the
 * engine's, and the gate is the point: a gated chunk is replaced with
 * silence before it leaves the device. WebRTC takes a `MediaStreamTrack`, not
 * buffers, so rather than hand the raw microphone track to the peer
 * connection (which would bypass the gate), each chunk is scheduled into a
 * `MediaStreamAudioDestinationNode` and that node's track is sent.
 *
 * Both sessions send the same track. Between chunks the destination outputs
 * silence, which is what the translation session wants: the docs ask for a
 * continuous stream, silence included.
 */

import { TARGET_SAMPLE_RATE } from './pcm.js'

/** What the session manager needs from an audio source. */
export interface AudioFeed {
  /** Called inside the user's gesture, before any await (iOS). */
  unlockSync(): void
  /** The track to send, or `null` where no audio stack exists (tests, Node). */
  track(): MediaStreamTrack | null
  /** One base64 PCM16 chunk at `TARGET_SAMPLE_RATE`. */
  push(base64Pcm16: string): void
  close(): void
}

/**
 * Lead added to the first chunk after a gap, so the next chunk can be
 * scheduled before this one ends. One 100 ms chunk of jitter is absorbed.
 */
const SCHEDULE_LEAD_S = 0.05
/**
 * Queued audio beyond this is dropped. A stalled tab otherwise builds a
 * backlog that plays out late, and a caption that lags the room is worse
 * than one that skips a fragment.
 *
 * Dropped means the incoming chunk is discarded. Pulling the playhead back
 * instead would schedule it on top of chunks already queued, and the model
 * would hear two stretches of speech mixed together.
 */
export const MAX_QUEUED_S = 0.5

export class PcmTrackFeed implements AudioFeed {
  private context: AudioContext | null = null
  private destination: MediaStreamAudioDestinationNode | null = null
  private playhead = 0

  unlockSync(): void {
    this.ensure()
    // Started inside the gesture; a suspended context sends a silent track.
    void this.context?.resume().catch(() => undefined)
  }

  track(): MediaStreamTrack | null {
    return this.ensure()?.stream.getAudioTracks()[0] ?? null
  }

  push(base64Pcm16: string): void {
    const context = this.context
    const destination = this.destination
    if (!context || !destination) return
    if (context.state !== 'running') {
      // A suspended context's clock is frozen: anything scheduled now would
      // pile into one window and play at once on resume. Drop the chunk, and
      // start clean once the context runs.
      if (context.state === 'suspended') void context.resume().catch(() => undefined)
      this.playhead = 0
      return
    }
    const now = context.currentTime
    if (this.playhead - now > MAX_QUEUED_S) return

    const samples = decodePcm16(base64Pcm16)
    if (samples.length === 0) return
    const buffer = context.createBuffer(1, samples.length, TARGET_SAMPLE_RATE)
    buffer.getChannelData(0).set(samples)
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(destination)

    if (this.playhead < now) this.playhead = now + SCHEDULE_LEAD_S
    source.start(this.playhead)
    this.playhead += buffer.duration
  }

  close(): void {
    const context = this.context
    this.context = null
    this.destination = null
    this.playhead = 0
    void context?.close().catch(() => undefined)
  }

  private ensure(): MediaStreamAudioDestinationNode | null {
    if (this.destination) return this.destination
    if (typeof AudioContext === 'undefined') return null
    this.context = new AudioContext()
    this.destination = this.context.createMediaStreamDestination()
    return this.destination
  }
}

/** Little-endian PCM16 in base64 to Float32 [-1, 1). */
export function decodePcm16(base64: string): Float32Array {
  const binary = typeof atob === 'function' ? atob(base64) : Buffer.from(base64, 'base64').toString('binary')
  const count = Math.floor(binary.length / 2)
  const out = new Float32Array(count)
  for (let i = 0; i < count; i += 1) {
    let value = binary.charCodeAt(2 * i) | (binary.charCodeAt(2 * i + 1) << 8)
    if (value >= 0x8000) value -= 0x10000
    out[i] = value / 0x8000
  }
  return out
}
