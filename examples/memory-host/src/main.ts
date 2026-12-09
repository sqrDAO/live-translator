import './fonts.css'
import './style.css'

// `command` / `commandfor` open and close the dialogs (Baseline since
// 2025-12). Older browsers get the polyfill, loaded only when it is missing.
if (!('commandForElement' in HTMLButtonElement.prototype)) void import('invokers-polyfill')

// Types only: the engine itself loads after sign-in (see `translator.ts`).
import type {
  CaptureDiagnostics,
  LangTag,
  LanguagePack,
  LatencyReport,
  LiveTranslateEngine,
  MintToken,
  RealtimeChannel,
  RealtimeChannelInput,
} from '@sqrdao/live-translate'
import { enVi } from '@sqrdao/live-translate/lang/en-vi'
import { enZh } from '@sqrdao/live-translate/lang/en-zh'
import { viZh } from '@sqrdao/live-translate/lang/vi-zh'

import { CaptionAnnouncements, htmlLang, splitBilingual } from './a11y'
import {
  arrivedWithSignInLink,
  authErrorMessage,
  decide,
  finishSignInLink,
  idToken,
  listRequests,
  recheck,
  rememberedLinkEmail,
  resendVerification,
  resetPassword,
  sendSignInLink,
  signIn,
  signInWithEmail,
  signOut,
  signUpWithEmail,
  watchAuth,
  type AccessRequest,
  type AuthState,
} from './auth'
import { MemorySink, type StoredUtterance } from './memory-sink'
import { bindThemeToggle } from './theme'
import { createMintToken } from './token-client'
import type * as Translator from './translator'
import { TranscriptHistory, TranscriptArchive, TRANSCRIPT_PREFIX, TRANSCRIPT_DELETE_PREFIX, transcriptText, type TranscriptRecorder, type TranscriptSession } from './transcript-history'

/** The pairs the token endpoint accepts, by the id sent as `pair`. */
const PACKS: Readonly<Record<string, LanguagePack>> = { 'en-vi': enVi, 'en-zh': enZh, 'vi-zh': viZh }
const PAIR_STORAGE_KEY = 'live-translate:pair'

/** Each language named in itself, for the caption tag and the direction buttons. */
const SHORT: Readonly<Record<LangTag, string>> = { en: 'EN', vi: 'VI', zh: '中文' }
const ENDONYM: Readonly<Record<LangTag, string>> = { en: 'ENGLISH', vi: 'TIẾNG VIỆT', zh: '中文' }

function rememberedPair(): string {
  try {
    const stored = window.localStorage.getItem(PAIR_STORAGE_KEY)
    return stored && Object.hasOwn(PACKS, stored) ? stored : 'en-vi'
  } catch {
    return 'en-vi'
  }
}

/**
 * The language pair this feed interprets between. Like the direction it is
 * pinned into every token, so it is read once per run and a change restarts.
 */
let pairId = rememberedPair()

/**
 * The operator-declared speaker language, or `null` for Auto.
 *
 * Auto runs both sessions and lets the engine infer the source per utterance,
 * which is right for a two-way conversation and wrong for a talk: one
 * mislabelled utterance puts a caption on the wrong side of the pair. A
 * declared direction removes the inference: the engine labels every
 * utterance with it. The model is not told (the OpenAI translation model
 * takes no prompt) and still detects the spoken language itself.
 */
let speakerLang: LangTag | null = null

/**
 * The engine's mint hook for one run, with that run's pair fixed in (see
 * `token-client.ts` for why per engine).
 */
function mintTokenForRun(): MintToken {
  return createMintToken(
    { pair: pairId },
    {
      fetch: (url, init) => fetch(url, init),
      // Fetched per mint: Firebase refreshes it near its one-hour expiry, so a
      // reconnect late in a long feed still presents a current one.
      bearer: idToken,
      // Send the person back to the gate rather than leaving a dead feed that
      // reads "mất kết nối".
      onUnauthorized: () => void recheck().then(showAuth, showAuthError),
    },
  )
}

// --- DOM ---------------------------------------------------------------------
const $ = <T extends HTMLElement>(sel: string): T => {
  const el = document.querySelector<T>(sel)
  if (!el) throw new Error(`missing element: ${sel}`)
  return el
}
/** A fresh copy of a `<template>`'s single root element. */
const cloneTemplate = <T extends HTMLElement>(sel: string): T =>
  $<HTMLTemplateElement>(sel).content.firstElementChild!.cloneNode(true) as T
/** The action an invoker button asked for: `show-modal`, `close`, ... */
const commandOf = (event: Event): string | undefined => (event as Event & { command?: string }).command
const feed = $('#feed')
const empty = $('#empty')
const announcer = $('#announcer')
const statusEl = $('#status')
const statusText = $('#status-text')
const micBtn = $<HTMLButtonElement>('#mic')
const deviceSel = $<HTMLSelectElement>('#device')
const diagEl = $('#diag')
const directionEl = $('#direction')
const pairSel = $<HTMLSelectElement>('#pair')

const STATUS_LABEL: Record<string, string> = {
  idle: 'sẵn sàng',
  connecting: 'đang kết nối…',
  live: 'đang dịch',
  degraded: 'một chiều bị gián đoạn',
  unavailable: 'mất kết nối',
  closed: 'đã dừng',
}

/**
 * Sets text that may be bilingual ("Vietnamese · English"), marking the
 * Vietnamese run `lang="vi"` so it is not read with the page's English voice.
 */
function setText(el: HTMLElement, text: string): void {
  const parts = splitBilingual(text)
  if (!parts) {
    el.textContent = text
    return
  }
  const vi = document.createElement('span')
  vi.lang = 'vi'
  vi.textContent = parts.vi
  el.replaceChildren(vi, parts.rest)
}

/** A run of text in one language, for labels that name languages in themselves. */
function langRun(tag: string, text: string): HTMLSpanElement {
  const span = document.createElement('span')
  span.lang = htmlLang(tag)
  span.textContent = text
  return span
}

function renderStatus(status: string): void {
  statusEl.dataset.state = status === 'live' ? 'open' : status === 'closed' ? 'idle' : status
  statusText.textContent = STATUS_LABEL[status] ?? status
}

const announcements = new CaptionAnnouncements()
/** The announcer keeps this many past translations for a reader to review. */
const ANNOUNCED_KEPT = 20

/** Hands a finished translation to the `role="log"` region, once. */
function announce(u: StoredUtterance, target: string): void {
  const text = announcements.take(u)
  if (!text) return
  const line = document.createElement('p')
  line.id = `said-${u.utteranceId}`
  line.lang = htmlLang(target)
  line.textContent = text
  announcer.append(line)
  while (announcer.childElementCount > ANNOUNCED_KEPT) announcer.firstElementChild!.remove()
}

/**
 * Within this many pixels of the top, the reader is following the newest
 * caption, and the feed keeps them there. Further down they are reading an
 * older one, and a new partial must not pull them away from it.
 */
const FOLLOWING_PX = 48

function renderUtterance(u: StoredUtterance): void {
  empty.hidden = true
  // Read before the DOM changes: prepending a card moves the scroll offset.
  const following = feed.scrollTop <= FOLLOWING_PX
  let el = document.getElementById(`utt-${u.utteranceId}`)
  if (!el) {
    el = cloneTemplate('#utt-template')
    el.id = `utt-${u.utteranceId}`
    feed.prepend(el)
  }
  el.dataset.lang = u.sourceLang
  el.classList.toggle('final', u.final)
  const target = PACKS[pairId]!.pair.find((lang) => lang !== u.sourceLang) ?? ''
  el.querySelector('.tag')!.replaceChildren(
    langRun(u.sourceLang, SHORT[u.sourceLang] ?? u.sourceLang),
    ' → ',
    langRun(target, ENDONYM[target] ?? target),
  )
  const original = el.querySelector<HTMLElement>('.original')!
  original.lang = htmlLang(u.sourceLang)
  original.textContent = u.original
  const translated = el.querySelector<HTMLElement>('.translated')!
  // The placeholder is the page's Vietnamese, not the target language.
  translated.lang = u.translated ? htmlLang(target) : 'vi'
  translated.textContent = u.translated || (u.final ? 'Chưa có bản dịch' : 'Đang dịch…')
  announce(u, target)
  // No `behavior`: CSS makes it smooth only for readers who allow motion.
  if (following) feed.scrollTo({ top: 0 })
}

function removeUtterance(utteranceId: string): void {
  document.getElementById(`utt-${utteranceId}`)?.remove()
  document.getElementById(`said-${utteranceId}`)?.remove()
  announcements.retract(utteranceId)
}

/**
 * The operator's answer to "which mic, and is audio reaching the model".
 *
 * `peakRms` near zero with chunks climbing is a silent or wrong input device;
 * a healthy `peakRms` with `gatedWhileAudible` climbing is the noise gate
 * eating real speech. The two look identical from the feed — both sit at
 * "đang dịch" and publish nothing — and cost hours apart without this line.
 */
let lastCapture: CaptureDiagnostics | null = null
let lastLatency: LatencyReport | null = null
let lastPaintedAt = 0

/**
 * What the sessions are doing, counted by wrapping `createChannel`.
 *
 * Audio leaving the microphone proves nothing on its own: a session that
 * opens and is closed by the server straight away reconnects behind the
 * status line, so the feed reads "đang dịch" while every chunk is dropped
 * into a socket that is not there. `frames` separates that from a session
 * that is connected and simply has nothing to say.
 */
type Wire = { sockets: number; frames: number; closes: number; lastClose: string }
const freshWire = (): Wire => ({ sockets: 0, frames: 0, closes: 0, lastClose: '' })

/**
 * Counted per run, and each socket reports only to the run that opened it.
 *
 * Stopping an engine closes its sockets, and those close events land *after*
 * the next run has started — so a single shared counter charged the previous
 * session's teardown to the new one. Switching direction restarts the feed,
 * which made the panel greet every switch with "⚠ 2 closes" for a session
 * whose sockets were both healthy: the one line an operator consults to tell
 * a dead feed from a quiet one, reporting the wrong session's death.
 */
let wire = freshWire()

function createChannel(input: RealtimeChannelInput): RealtimeChannel {
  // Only an engine calls this, and an engine exists only once it has loaded.
  const inner = translator!.createWebRtcChannel(input)
  const run = wire
  run.sockets += 1
  // The manager assigns the handlers after this returns, so the counting
  // sits between the real connection and whatever it assigns.
  const outer: RealtimeChannel = {
    get readyState() {
      return inner.readyState
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send: (data) => inner.send(data),
    close: () => inner.close(),
  }
  inner.onopen = () => outer.onopen?.()
  inner.onerror = () => outer.onerror?.()
  inner.onmessage = (event) => {
    if (run === wire) {
      run.frames += 1
      paint()
    }
    outer.onmessage?.(event)
  }
  inner.onclose = (event) => {
    if (run === wire) {
      run.closes += 1
      run.lastClose = `${event?.code ?? ''}${event?.reason ? ` ${event.reason}` : ''}`.trim()
      paint(true)
    }
    outer.onclose?.(event)
  }
  return outer
}

function renderDiagnostics(d: CaptureDiagnostics): void {
  lastCapture = d
  paint(true)
}

/**
 * Measured latencies only, under one p50/p95 label. The session whose target
 * is the speaker's own language never outputs, so an "output —" for it is the
 * expected shape, not news, and printing it per language only buried the
 * numbers that were measured.
 */
function latencyParts(): string[] {
  const ms = (s: { p50: number; p95: number }) => `${s.p50}/${s.p95}ms`
  const parts = PACKS[pairId]!.pair.flatMap((lang) => {
    const recognition = lastLatency?.captureToFirstRecognition[lang]
    const translation = lastLatency?.captureToFirstTranslation[lang]
    return [
      ...(recognition ? [`${lang} heard ${ms(recognition)}`] : []),
      ...(translation ? [`${lang} out ${ms(translation)}`] : []),
    ]
  })
  return parts.length ? [`onset→ (p50/p95): ${parts.join(', ')}`] : []
}

/** Throttled: frames arrive ~10/s per session and each one would repaint. */
function paint(force = false): void {
  const now = Date.now()
  if (!force && now - lastPaintedAt < 250) return
  lastPaintedAt = now
  diagEl.hidden = false
  const rms = (value: number) => value.toFixed(3)
  const d = lastCapture
  diagEl.textContent = [
    ...(d
      ? [
          d.microphoneLabel,
          `${(d.contextSampleRate / 1000).toFixed(0)}kHz`,
          `${d.chunksSent} chunks`,
          `rms ${rms(d.lastChunkRms)} (peak ${rms(d.peakRms)})`,
          `gate ${rms(d.threshold)} over floor ${rms(d.noiseFloor)}`,
          `${d.droppedSilentChunks} silent`,
          ...(d.gatedWhileAudible > 0 ? [`⚠ ${d.gatedWhileAudible} gated while audible`] : []),
        ]
      : []),
    ...latencyParts(),
    `${wire.sockets} sockets`,
    `${wire.frames} frames in`,
    ...(wire.closes > 0 ? [`⚠ ${wire.closes} closes (last ${wire.lastClose})`] : []),
  ].join(' · ')
}

/** What the engine will actually open when the picker is left on default. */
function rememberedDevice(): string {
  if (!translator) return ''
  try {
    return window.localStorage.getItem(translator.DEFAULT_DEVICE_STORAGE_KEY) ?? ''
  } catch {
    return ''
  }
}

/**
 * Device labels are blank until the microphone permission is granted, so this
 * runs again after the first successful start.
 *
 * The remembered device is preselected rather than left implicit. The picker
 * used to read "default microphone" whenever the operator had not touched it
 * *this page load*, while the engine went on opening a device remembered from
 * some earlier session — so the one control that says which microphone is in
 * use disagreed with the microphone in use, in the exact situation where an
 * operator is staring at it wondering why no captions arrive.
 */
async function refreshDevices(): Promise<void> {
  if (!navigator.mediaDevices?.enumerateDevices) return
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => [])
  const mics = devices.filter((d) => d.kind === 'audioinput')
  if (mics.length === 0) return
  // A remembered id that no longer matches any device leaves the select on
  // '', which is the truth: the engine's own fallback will take the default.
  const chosen = deviceSel.value || rememberedDevice()
  deviceSel.replaceChildren(new Option('default microphone', ''))
  for (const mic of mics) {
    deviceSel.add(new Option(mic.label || `microphone ${mic.deviceId.slice(0, 6)}`, mic.deviceId))
  }
  if (chosen) deviceSel.value = chosen
}

/**
 * The engine module, once loaded. It is fetched when someone is let in, not
 * with the page: the gate is all most first visits see, and it should paint
 * without waiting for code it does not run.
 */
let translator: typeof Translator | null = null
let loadingTranslator: Promise<void> | null = null

function loadTranslator(): void {
  if (translator || loadingTranslator) return
  micBtn.disabled = true
  loadingTranslator = import('./translator')
    .then(
      (module) => {
        translator = module
        // Reads the engine's remembered device, so it waits for the engine.
        void refreshDevices()
      },
      (error: unknown) => {
        // A failed chunk (a deploy replaced it, the network dropped): the mic
        // stays enabled, and tapping it tries the download again.
        console.error(error)
        renderStatus('unavailable')
      },
    )
    .finally(() => {
      loadingTranslator = null
      micBtn.disabled = false
    })
}

// --- engine ------------------------------------------------------------------
bindThemeToggle($<HTMLButtonElement>('#theme-toggle'), () => window.localStorage)

const transcripts = new TranscriptHistory(() => window.localStorage)
const archive = new TranscriptArchive(transcripts, renderStorageStatus)
let recorder: TranscriptRecorder | null = null
const dialog = $<HTMLDialogElement>('#history-dialog')
const sessionSel = $<HTMLSelectElement>('#history-session')
const downloadBtn = $<HTMLButtonElement>('#history-download')
const deleteBtn = $<HTMLButtonElement>('#history-delete')
const deleteDialog = $<HTMLDialogElement>('#delete-dialog')
let storedSessions: TranscriptSession[] = []
let historySessions: TranscriptSession[] = []
let storageOperationFailed = false
let showingStorageError = false

function renderStorageStatus(): void {
  const failed = archive.failed || storageOperationFailed
  if (failed === showingStorageError) return
  showingStorageError = failed
  $('#hint-text').textContent = failed
    ? 'History storage is unavailable. Download unsaved transcripts before leaving.'
    : 'Transcripts saved in this browser · no audio recording'
  $('#history-error').hidden = !failed
  $('#history-error').textContent = failed
    ? 'Browser storage is unavailable or full. Unsaved sessions remain available to download until you leave this page.'
    : ''
}

function selectedSession(): TranscriptSession | undefined {
  return historySessions.find((session) => session.id === sessionSel.value)
}

function renderHistory(): void {
  const selected = selectedSession()
  const text = selected ? transcriptText(selected) : 'No recorded sessions yet.'
  // Leave the DOM and scroll position alone when viewing an unchanged past session.
  if ($('#history-transcript').textContent !== text) $('#history-transcript').textContent = text
  downloadBtn.disabled = !selected
  deleteBtn.disabled = !selected || ((running || stoppingRun) && selected.id === recorder?.session.id)
}

function sessionLabel(session: TranscriptSession): string {
  const count = session.utterances.length
  return `${new Date(session.startedAt).toLocaleString()} · ${session.speakerLang ?? 'Auto'} · ${count} ${count === 1 ? 'utterance' : 'utterances'}`
}

function refreshHistory(): void {
  const previous = sessionSel.value
  try {
    storedSessions = transcripts.list()
    storageOperationFailed = false
  } catch {
    storageOperationFailed = true
  }
  renderStorageStatus()
  historySessions = archive.merge(storedSessions)
  sessionSel.replaceChildren(...historySessions.map((session) => new Option(sessionLabel(session), session.id)))
  if (historySessions.some((session) => session.id === previous)) sessionSel.value = previous
  renderHistory()
}

/** Live captions update their own option only, with no storage scan. */
function updateLiveHistory(run: TranscriptRecorder): void {
  if (!dialog.open || run.deleted) return
  historySessions = archive.merge(storedSessions)
  let option = Array.from(sessionSel.options).find((item) => item.value === run.session.id)
  if (!option && run.session.utterances.length) {
    option = new Option('', run.session.id)
    sessionSel.add(option, 0)
  }
  const label = sessionLabel(run.session)
  if (option && option.textContent !== label) option.textContent = label
  if (sessionSel.value === run.session.id) renderHistory()
}

// The History button opens the dialog by itself (`command="show-modal"`); the
// `command` event fires on the dialog just before it shows, so the list is
// current when it appears.
dialog.addEventListener('command', (event) => {
  if (commandOf(event) !== 'show-modal') return
  archive.flush()
  refreshHistory()
})
sessionSel.addEventListener('change', renderHistory)
downloadBtn.addEventListener('click', () => {
  const session = selectedSession()
  if (!session) return
  const url = URL.createObjectURL(new Blob([transcriptText(session)], { type: 'text/plain;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = `transcript-${new Date(session.startedAt).toISOString().replace(/[:.]/g, '-')}.txt`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
})
// "Delete session" opens the confirm dialog; only its Delete button, which
// closes it with `returnValue` "delete", deletes. Esc and Cancel leave it ''.
deleteDialog.addEventListener('close', () => {
  const confirmed = deleteDialog.returnValue === 'delete'
  deleteDialog.returnValue = ''
  const session = selectedSession()
  if (!confirmed || !session || ((running || stoppingRun) && session.id === recorder?.session.id)) return
  try {
    transcripts.delete(session.id)
    archive.discard(session.id)
    archive.flush()
    refreshHistory()
  } catch {
    storageOperationFailed = true
    renderStorageStatus()
  }
  // Focus went back to Delete; with the last session gone that button is
  // disabled, and a disabled button drops focus to the page.
  if (deleteBtn.disabled) $('#history-close').focus()
})
let storageRefreshTimer: ReturnType<typeof setTimeout> | undefined
window.addEventListener('storage', (event) => {
  if (event.key !== null && !event.key.startsWith(TRANSCRIPT_PREFIX) && !event.key.startsWith(TRANSCRIPT_DELETE_PREFIX)) return
  if (event.key?.startsWith(TRANSCRIPT_DELETE_PREFIX) && event.newValue !== null) {
    archive.discard(event.key.slice(TRANSCRIPT_DELETE_PREFIX.length))
  }
  if (!dialog.open || storageRefreshTimer !== undefined) return
  storageRefreshTimer = setTimeout(() => {
    storageRefreshTimer = undefined
    refreshHistory()
  }, 1000)
})
window.addEventListener('pagehide', () => archive.flush())
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') archive.flush()
})

let engine: LiveTranslateEngine | null = null
let running = false
let stoppingRun = false
let stopPromise: Promise<void> | null = null

function stop(): Promise<void> {
  if (stopPromise) return stopPromise
  stoppingRun = true
  micBtn.disabled = true
  running = false
  micBtn.classList.remove('on')
  const stopping = engine
  const stoppingRecorder = recorder
  stopPromise = (async () => {
    try {
      await stopping?.stop()
    } catch (error) {
      console.error(error)
      renderStatus('unavailable')
    } finally {
      if (stoppingRecorder) archive.finish(stoppingRecorder)
      if (engine === stopping) engine = null
      if (recorder === stoppingRecorder) recorder = null
      stoppingRun = false
      stopPromise = null
      micBtn.disabled = false
      micBtn.setAttribute('aria-label', 'Start translating')
    }
    if (dialog.open) refreshHistory()
  })()
  return stopPromise
}

function start(): void {
  if (running || stoppingRun || !translator) return
  // Each run builds a fresh engine, so utterance ids restart at `u0` and
  // `renderUtterance` would find the previous run's elements by id and
  // overwrite them where they sit — new captions scattered among stale ones at
  // old scroll positions instead of prepended. `MemorySink.prepare()` clears
  // the sink; the DOM is the host's to clear. Keep `empty`: it is a child of
  // the feed, not a sibling.
  feed.replaceChildren(empty)
  empty.hidden = false
  announcer.replaceChildren()
  announcements.reset()

  // Two sessions either way. In Auto the engine decides the source per
  // utterance; with a declared direction it is told, and so is the model.
  wire = freshWire()
  lastLatency = null
  const runRecorder = archive.begin(speakerLang)
  recorder = runRecorder
  const sink = new MemorySink({
    onUtterance: (u) => {
      runRecorder.record(u)
      renderUtterance(u)
      updateLiveHistory(runRecorder)
    },
    onRetract: (id) => {
      runRecorder.retract(id)
      removeUtterance(id)
      updateLiveHistory(runRecorder)
    },
    onStatus: renderStatus,
  })
  engine = new translator.LiveTranslateEngine({
    languages: PACKS[pairId]!,
    allowSourceOnly: true,
    partialSegmentIntervalMs: 100,
    onLatency: (report) => { lastLatency = report; paint() },
    sink,
    mintToken: mintTokenForRun(),
    createChannel,
    // Fixed for this engine's lifetime, which is why changing it restarts.
    ...(speakerLang ? { forcedSourceLang: speakerLang } : {}),
    onSocketClose: (info) => console.warn('[socket closed]', info),
    onError: (error) => {
      console.error(error)
      renderStatus('unavailable')
    },
    onDead: () => void stop(),
  })
  // Unlock the AudioContext synchronously inside the tap, before any await —
  // iOS Safari loses the gesture otherwise.
  try {
    engine.unlockAudioSync()
  } catch (error) {
    console.error(error)
    renderStatus('unavailable')
    void stop()
    return
  }
  const startingEngine = engine
  running = true
  micBtn.setAttribute('aria-label', 'Stop translating')
  micBtn.classList.add('on')
  void engine
    .start({
      microphone: {
        onDiagnostics: renderDiagnostics,
        // Empty value = let the engine use its remembered device, then the
        // browser default. Chrome's default is not always the mic in the room.
        ...(deviceSel.value ? { deviceId: deviceSel.value } : {}),
      },
    })
    .then(refreshDevices)
    .catch((error) => {
      if (engine !== startingEngine) return
      console.error(error)
      renderStatus('unavailable')
      void stop()
    })
}

// The engine must be loaded before the tap: `start` unlocks audio inside the
// tap itself, and waiting for a download there would lose the gesture on iOS.
// So the mic stays disabled until sign-in loads it (`loadTranslator`).
micBtn.disabled = true
micBtn.addEventListener('click', () => {
  if (running) void stop()
  else if (!translator) loadTranslator()
  else start()
})

/**
 * Rebuilds the declared-direction options for the current pair; Auto stays.
 * A radio group, so it is one Tab stop and arrow keys move the choice.
 */
function buildDirectionButtons(): void {
  for (const input of directionEl.querySelectorAll('input[name="direction"]:not([value="auto"])')) input.closest('label')?.remove()
  const [first, second] = PACKS[pairId]!.pair
  for (const [from, to] of [[first, second], [second, first]] as const) {
    const input = document.createElement('input')
    input.type = 'radio'
    input.name = 'direction'
    input.value = from
    const label = document.createElement('label')
    label.append(input, langRun(from, SHORT[from] ?? from), '→', langRun(to, SHORT[to] ?? to))
    directionEl.append(label)
  }
}

function renderDirection(): void {
  for (const input of directionEl.querySelectorAll<HTMLInputElement>('input[name="direction"]')) {
    input.checked = (input.value === 'auto' ? null : input.value) === speakerLang
  }
}

directionEl.addEventListener('change', (event) => {
  const input = event.target as HTMLInputElement
  if (input.name !== 'direction' || !input.checked) return
  const chosen = input.value === 'auto' ? null : (input.value as LangTag)
  if (chosen === speakerLang) return
  speakerLang = chosen
  renderDirection()
  restartIfRunning()
})

pairSel.addEventListener('change', () => {
  if (!Object.hasOwn(PACKS, pairSel.value) || pairSel.value === pairId) return
  pairId = pairSel.value
  try {
    window.localStorage.setItem(PAIR_STORAGE_KEY, pairId)
  } catch {
    // A per-viewer convenience; the pair still applies to this page.
  }
  // A declared speaker language may not be in the new pair, and Auto is the
  // only direction every pair shares.
  speakerLang = null
  buildDirectionButtons()
  renderDirection()
  restartIfRunning()
})

function restartIfRunning(): void {
  // The pair and the direction are pinned into every token this feed already
  // minted, so a running engine cannot adopt either: the sessions would keep
  // the prompt they opened with while the captions carried the new label.
  // Tear down and rebuild — the feed clears and both sessions re-mint.
  if (running) {
    void stop().then(() => {
      // Restart with the latest pair and direction after teardown finishes.
      if (!running) start()
    })
  }
}

pairSel.value = pairId
buildDirectionButtons()
renderDirection()

// --- Sign-in -----------------------------------------------------------------
// The server is the gate (`/api/token` mints for approved callers only); this
// decides which screen to show. First sign-in files an access request, which
// an admin approves in the Firebase console.
const gateEl = $('#gate')
const gateVi = $('#gate-vi')
const gateEn = $('#gate-en')
const gateError = $('#gate-error')
const gateStatus = $('#gate-status')
const fieldError = $('#gate-field-error')
const signInBtn = $<HTMLButtonElement>('#gate-signin')
const recheckBtn = $<HTMLButtonElement>('#gate-recheck')
const switchBtn = $<HTMLButtonElement>('#gate-switch')
const resendBtn = $<HTMLButtonElement>('#gate-resend')
const gateForm = $<HTMLFormElement>('#gate-form')
const emailInput = $<HTMLInputElement>('#gate-email')
const passwordInput = $<HTMLInputElement>('#gate-password')
const submitBtn = $<HTMLButtonElement>('#gate-submit')
const toggleBtn = $<HTMLButtonElement>('#gate-toggle')
const gateHint = $('#gate-hint')
const passwordMethod = $<HTMLInputElement>('input[name="method"][value="password"]')
const linkMethod = $<HTMLInputElement>('input[name="method"][value="link"]')
/** Set on the return trip from an emailed link whose address must be re-entered. */
let finishingLink = false
const accountEl = $('#account')
const accountEmail = $('#account-email')
const signOutBtn = $<HTMLButtonElement>('#signout')

/**
 * The gate's messages. A failure goes to the `role="alert"` region, a
 * confirmation ("link sent") to the `role="status"` one; showing either
 * clears the other, and both clear any field's error.
 */
function showGateError(message: string | null): void {
  clearFieldError()
  setText(gateStatus, '')
  setText(gateError, message ?? '')
}

function showGateStatus(message: string): void {
  clearFieldError()
  setText(gateError, '')
  setText(gateStatus, message)
}

/** Lists `ids` in the field's aria-describedby, in order, skipping blanks. */
function describe(field: HTMLElement, ...ids: (string | false)[]): void {
  const list = ids.filter(Boolean).join(' ')
  if (list) field.setAttribute('aria-describedby', list)
  else field.removeAttribute('aria-describedby')
}

/** Ids of the hint, by field, for the current mode (see `setFormMode`). */
let hintFor: { email: boolean; password: boolean } = { email: false, password: false }

function describeFields(errorOn: HTMLInputElement | null): void {
  describe(emailInput, hintFor.email && 'gate-hint', errorOn === emailInput && 'gate-field-error')
  describe(passwordInput, hintFor.password && 'gate-hint', errorOn === passwordInput && 'gate-field-error')
}

/**
 * Ties a check's message to the field that failed it and moves focus there,
 * so the field is announced as invalid together with the message.
 */
function showFieldError(field: HTMLInputElement, message: string): void {
  setText(gateError, '')
  setText(gateStatus, '')
  for (const input of [emailInput, passwordInput]) input.setAttribute('aria-invalid', String(input === field))
  setText(fieldError, message)
  describeFields(field)
  field.focus()
}

function clearFieldError(): void {
  for (const input of [emailInput, passwordInput]) input.setAttribute('aria-invalid', 'false')
  setText(fieldError, '')
  describeFields(null)
}

// Typing into the field at fault takes its error away.
for (const input of [emailInput, passwordInput]) {
  input.addEventListener('input', () => {
    if (input.getAttribute('aria-invalid') === 'true') clearFieldError()
  })
}

function showAuthError(error: unknown): void {
  showGateError(authErrorMessage(error))
}

/** The gate's wording per state: Vietnamese first, English beneath, as elsewhere. */
const GATE_TEXT = {
  out: ['Đăng nhập để sử dụng', 'approved accounts only'],
  unverified: ['Xác nhận email', 'open the link we emailed you, then check again'],
  waiting: ['Đang chờ duyệt', 'access requested · an admin will approve it'],
  denied: ['Không có quyền truy cập', 'access was not approved'],
} as const

function showAuth(state: AuthState): void {
  // Firebase reports "signed out" as it starts, which would otherwise wipe
  // the prompt to re-enter the email a link was sent to.
  if (!finishingLink) showGateError(null)
  if (state.kind === 'signed-in' && state.access === 'approved') {
    document.body.dataset.auth = 'in'
    // One main landmark at a time: the feed now, the gate otherwise.
    gateEl.hidden = true
    feed.hidden = false
    accountEmail.textContent = state.dev ? `${state.email} · development, no sign-in` : state.email
    // The development user has no session to end.
    signOutBtn.hidden = Boolean(state.dev)
    requestsOpenBtn.hidden = !state.admin
    accountEl.hidden = false
    if (state.admin) void refreshRequests()
    loadTranslator()
    return
  }
  if (requestsDialog.open) requestsDialog.close()
  if (running) void stop()
  accountEl.hidden = true
  const gate =
    state.kind === 'signed-out'
      ? 'out'
      : state.access === 'denied'
        ? 'denied'
        : state.access === 'unverified'
          ? 'unverified'
          : 'waiting'
  document.body.dataset.auth = gate
  feed.hidden = true
  gateEl.hidden = false
  gateVi.textContent = GATE_TEXT[gate][0]
  gateEn.textContent = state.kind === 'signed-in' ? `${state.email} · ${GATE_TEXT[gate][1]}` : GATE_TEXT[gate][1]
  signInBtn.hidden = gate !== 'out'
  recheckBtn.hidden = gate !== 'waiting' && gate !== 'unverified'
  resendBtn.hidden = gate !== 'unverified'
  switchBtn.hidden = gate === 'out'
}

// Each sign-in path's resulting state arrives through `watchAuth`.
signInBtn.addEventListener('click', () => {
  showGateError(null)
  signIn().catch(showAuthError)
})

type FormMode = 'signin' | 'signup' | 'link'

/**
 * Shows one way in at a time. The fields, the hint and the submit button's
 * label all follow the mode, so the button always says what it will do.
 */
function setFormMode(mode: FormMode): void {
  gateForm.dataset.mode = mode
  passwordMethod.checked = mode !== 'link'
  linkMethod.checked = mode === 'link'
  // Lets password managers offer to save a new password, or fill a saved one.
  passwordInput.autocomplete = mode === 'signup' ? 'new-password' : 'current-password'
  // The constraints the submit handler checks. A hidden field is disabled
  // so it is not checked at all; an existing password is never too short.
  passwordInput.disabled = mode === 'link'
  if (mode === 'signup') passwordInput.minLength = 8
  else passwordInput.removeAttribute('minlength')
  setText(submitBtn, {
    signin: 'Đăng nhập · Sign in',
    signup: 'Tạo tài khoản · Create account',
    link: finishingLink ? 'Hoàn tất · Finish sign-in' : 'Gửi liên kết · Email me a sign-in link',
  }[mode])
  setText(toggleBtn, mode === 'signup' ? 'Đã có tài khoản? · Sign in instead' : 'Chưa có tài khoản? · Create an account')
  gateHint.textContent = {
    signin: '',
    signup: 'At least 8 characters. We will email you a link to confirm the address.',
    link: 'No password: we email you a one-time link that signs you in.',
  }[mode]
  // The hint describes the field it is about: the password rules, or what
  // the address will be used for.
  hintFor = { email: mode === 'link', password: mode === 'signup' }
  showGateError(null)
}

function formMode(): FormMode {
  const mode = gateForm.dataset.mode
  return mode === 'signup' || mode === 'link' ? mode : 'signin'
}

passwordMethod.addEventListener('change', () => setFormMode('signin'))
linkMethod.addEventListener('change', () => setFormMode('link'))
toggleBtn.addEventListener('click', () => setFormMode(formMode() === 'signup' ? 'signin' : 'signup'))

/** Disables the form while `work` runs; logs and shows any failure. */
function busy(work: Promise<unknown>): void {
  const buttons = gateForm.querySelectorAll<HTMLButtonElement>('button')
  for (const button of buttons) button.disabled = true
  work
    .catch((error: unknown) => {
      // The code (e.g. auth/email-already-in-use) is what to look for when a
      // sign-in "does nothing".
      console.error('[sign-in]', error)
      showAuthError(error)
    })
    .finally(() => {
      for (const button of buttons) button.disabled = false
    })
}

gateForm.addEventListener('submit', (event) => {
  event.preventDefault()
  const mode = formMode()
  emailInput.value = emailInput.value.trim()
  const email = emailInput.value
  const password = passwordInput.value
  // The markup's constraints decide (`required`, `type=email`, `minlength`
  // for a new password); the messages are the page's own, in both languages.
  if (emailInput.validity.valueMissing) {
    showFieldError(emailInput, 'Nhập email · Enter your email address.')
    return
  }
  if (!emailInput.validity.valid) {
    showFieldError(emailInput, 'Email không hợp lệ · That is not a valid email address.')
    return
  }
  if (mode === 'link') {
    showGateError(null)
    busy(
      finishingLink
        ? finishSignInLink(email).then(() => {
            finishingLink = false
            setFormMode('link')
          })
        : sendSignInLink(email).then(() =>
            showGateStatus(`Đã gửi liên kết đến ${email} · A sign-in link is on its way to ${email}. Open it in this browser.`),
          ),
    )
    return
  }
  if (passwordInput.validity.valueMissing) {
    showFieldError(passwordInput, 'Nhập mật khẩu · Enter your password.')
    return
  }
  // `minlength` alone only flags a value the person typed, not one a
  // password manager filled, so the length is checked here too.
  if (mode === 'signup' && (passwordInput.validity.tooShort || password.length < 8)) {
    showFieldError(passwordInput, 'Mật khẩu quá yếu · Password too weak — use at least 8 characters.')
    return
  }
  showGateError(null)
  busy((mode === 'signup' ? signUpWithEmail(email, password) : signInWithEmail(email, password)).then(() => (passwordInput.value = '')))
})

/**
 * The return trip from an emailed link: finish at once when this browser sent
 * it, otherwise ask for the address — the link is only good with it.
 */
function resumeSignInLink(): void {
  if (!arrivedWithSignInLink()) return
  const email = rememberedLinkEmail()
  if (email) {
    busy(finishSignInLink(email))
    return
  }
  finishingLink = true
  setFormMode('link')
  showGateStatus('Nhập lại email để hoàn tất · Enter the email the link was sent to, then press Finish sign-in.')
}

$('#gate-forgot').addEventListener('click', () => {
  const email = emailInput.value.trim()
  if (!email) {
    showFieldError(emailInput, 'Nhập email trước · Enter your email first, then press this again.')
    return
  }
  busy(
    resetPassword(email)
      // Worded the same whether or not the account exists: with enumeration
      // protection on, Firebase does not say, and neither should this.
      .then(() => showGateStatus(`Nếu ${email} có tài khoản, liên kết đặt lại đã được gửi · If ${email} has an account, a reset link is on its way.`)),
  )
})

resendBtn.addEventListener('click', () => {
  resendBtn.disabled = true
  resendVerification()
    .then(() => showGateStatus('Đã gửi lại · Sent — check your inbox and spam folder.'))
    .catch(showAuthError)
    .finally(() => (resendBtn.disabled = false))
})

recheckBtn.addEventListener('click', () => {
  recheckBtn.disabled = true
  recheck()
    .then(showAuth, showAuthError)
    .finally(() => (recheckBtn.disabled = false))
})

for (const button of [switchBtn, signOutBtn]) {
  button.addEventListener('click', () => {
    void stop()
      .then(signOut)
      .catch(showAuthError)
  })
}

// --- Access requests (admins) -------------------------------------------------
// Shown only to admins, but not trusted to them: `/api/requests` and the
// Firestore rules refuse everyone else whatever this page does.
const requestsOpenBtn = $<HTMLButtonElement>('#requests-open')
const requestsDialog = $<HTMLDialogElement>('#requests-dialog')
const requestsList = $('#requests-list')
const requestsError = $('#requests-error')
let requests: AccessRequest[] = []

function showRequestsError(message: string | null): void {
  requestsError.textContent = message ?? ''
  requestsError.hidden = !message
}

const STATUS_TEXT: Record<AccessRequest['status'], string> = {
  pending: 'chờ duyệt · pending',
  approved: 'đã duyệt · approved',
  denied: 'từ chối · denied',
}

function when(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString() : ''
}

function renderRequests(): void {
  const pending = requests.filter((r) => r.status === 'pending').length
  requestsOpenBtn.textContent = pending ? `Requests (${pending})` : 'Requests'
  // Pending first, newest first within each group (the server sends newest first).
  const ordered = [...requests].sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending'))
  if (!ordered.length) {
    const li = document.createElement('li')
    const p = document.createElement('p')
    p.className = 'requests-empty'
    p.textContent = 'No requests yet.'
    li.append(p)
    requestsList.replaceChildren(li)
    return
  }
  requestsList.replaceChildren(
    ...ordered.map((r) => {
      const li = cloneTemplate<HTMLLIElement>('#request-template')
      li.dataset.status = r.status
      li.dataset.uid = r.uid
      li.querySelector('strong')!.textContent = r.name ? `${r.name} · ${r.email ?? r.uid}` : (r.email ?? r.uid)
      const decided = r.decidedBy ? ` · ${r.decidedBy}, ${when(r.decidedAt)}` : ''
      setText(li.querySelector<HTMLElement>('.request-meta')!, `${STATUS_TEXT[r.status]} · asked ${when(r.requestedAt)}${decided}`)
      // A decided row keeps only the action that would reverse it.
      for (const button of li.querySelectorAll<HTMLButtonElement>('button[data-decide]')) {
        button.hidden = button.dataset.decide === r.status
      }
      return li
    }),
  )
}

async function refreshRequests(): Promise<void> {
  try {
    requests = await listRequests()
    showRequestsError(null)
    renderRequests()
  } catch (error) {
    showRequestsError(`Could not load requests: ${error instanceof Error ? error.message : String(error)}`)
  }
}

requestsDialog.addEventListener('command', (event) => {
  if (commandOf(event) === 'show-modal') void refreshRequests()
})

requestsList.addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-decide]')
  const uid = button?.closest<HTMLElement>('.request')?.dataset.uid
  if (!button || !uid) return
  const status = button.dataset.decide as AccessRequest['status']
  for (const b of requestsList.querySelectorAll<HTMLButtonElement>(`[data-uid="${CSS.escape(uid)}"] button`)) b.disabled = true
  decide(uid, status)
    .then(refreshRequests)
    .catch((error: unknown) => {
      showRequestsError(`Could not save that decision: ${error instanceof Error ? error.message : String(error)}`)
      renderRequests()
    })
})

watchAuth(showAuth, showAuthError).then(resumeSignInLink, (error: unknown) => {
  document.body.dataset.auth = 'out'
  // The gate starts `hidden`, and that attribute now always wins: show it here
  // too, or a failed auth start-up leaves a blank page.
  gateEl.hidden = false
  signInBtn.hidden = true
  showAuthError(error)
})
