import { describe, expect, it } from 'vitest'
import { CHUNK_MS, SAMPLES_PER_CHUNK, TARGET_SAMPLE_RATE, VAD_DEFAULTS } from '../src/audio/pcm.js'
import { MAX_QUEUED_S } from '../src/audio/track-feed.js'
import {
  HEARTBEAT_INTERVAL_MS,
  IDLE_FINALIZE_MS,
  IDLE_POLL_INTERVAL_MS,
  MAX_UTTERANCE_MS,
  MAX_UTTERANCE_SENTENCES,
  PARTIAL_SEGMENT_INTERVAL_MS,
  SPEECH_RUN_GAP_MS,
  STATE_WRITE_INTERVAL_MS,
} from '../src/engine.js'
import { TURN_SILENCE_MS } from '../src/openai/config.js'
import { RECONNECT_BASE_DELAY_MS, RECONNECT_MAX_ATTEMPTS } from '../src/session/live-session.js'
import { CONNECT_TIMEOUT_MS, DISCONNECTED_GRACE_MS } from '../src/session/webrtc.js'
import { SOURCE_TRANSLATION_GRACE_MS } from '../src/transcript/coordinator.js'

/**
 * ADR-001: the engine's timing and gating constants were derived from real
 * rooms, not chosen. This pins every exported one so a change shows up as an
 * explicit inline-snapshot diff, to land in its own commit with its own
 * evidence (README, "ADR-001 — measure, don't assume"). Do not run
 * `vitest -u` to make this pass; justify the new value instead.
 */
describe('empirically derived constants (ADR-001)', () => {
  it('pins every exported tuning constant', () => {
    expect({
      // audio/pcm
      TARGET_SAMPLE_RATE,
      CHUNK_MS,
      SAMPLES_PER_CHUNK,
      VAD_DEFAULTS,
      // audio/track-feed
      MAX_QUEUED_S,
      // openai/config
      TURN_SILENCE_MS,
      // engine
      STATE_WRITE_INTERVAL_MS,
      PARTIAL_SEGMENT_INTERVAL_MS,
      HEARTBEAT_INTERVAL_MS,
      IDLE_FINALIZE_MS,
      IDLE_POLL_INTERVAL_MS,
      MAX_UTTERANCE_SENTENCES,
      MAX_UTTERANCE_MS,
      SPEECH_RUN_GAP_MS,
      // session
      RECONNECT_BASE_DELAY_MS,
      RECONNECT_MAX_ATTEMPTS,
      CONNECT_TIMEOUT_MS,
      DISCONNECTED_GRACE_MS,
      // transcript/coordinator
      SOURCE_TRANSLATION_GRACE_MS,
    }).toMatchInlineSnapshot(`
      {
        "CHUNK_MS": 100,
        "CONNECT_TIMEOUT_MS": 15000,
        "DISCONNECTED_GRACE_MS": 5000,
        "HEARTBEAT_INTERVAL_MS": 4000,
        "IDLE_FINALIZE_MS": 1500,
        "IDLE_POLL_INTERVAL_MS": 250,
        "MAX_QUEUED_S": 0.5,
        "MAX_UTTERANCE_MS": 10000,
        "MAX_UTTERANCE_SENTENCES": 3,
        "PARTIAL_SEGMENT_INTERVAL_MS": 250,
        "RECONNECT_BASE_DELAY_MS": 1000,
        "RECONNECT_MAX_ATTEMPTS": 5,
        "SAMPLES_PER_CHUNK": 1600,
        "SOURCE_TRANSLATION_GRACE_MS": 2500,
        "SPEECH_RUN_GAP_MS": 200,
        "STATE_WRITE_INTERVAL_MS": 500,
        "TARGET_SAMPLE_RATE": 16000,
        "TURN_SILENCE_MS": 800,
        "VAD_DEFAULTS": {
          "attackFrames": 2,
          "marginRatio": 3,
          "maxHoldFrames": 100,
          "minRms": 0.0005,
          "releaseFrames": 6,
          "subWindows": 5,
        },
      }
    `)
  })
})
