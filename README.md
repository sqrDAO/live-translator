# @sqrdao/live-translate

A host-agnostic **live speech translation engine**: browser audio in, merged
bilingual utterances out.

It opens two OpenAI realtime translation sessions (`gpt-realtime-translate`)
over WebRTC (one per target language, both fed the same gated audio track),
reconciles their incremental transcripts
into utterances, and hands each utterance to whatever the host wants to do with
it. It asserts **nothing** about storage, identity, or the surface the text
appears on.

This is a port of a working, event-proven implementation — two live conference
days in two cities and many defect-driven revisions, on Gemini Live.
It moved to OpenAI on 2026-12-03 (see “The OpenAI switch” below); the
protocol layer is new and not yet rehearsed, the layers above it are not. Almost every
constant and every counter-intuitive branch exists because a real room broke
without it; the comments that explain them are the incident history and are
load-bearing.

> **Status — licensed MIT; the name is still provisional.**
> Licensed under the [MIT License](LICENSE), copyright sqrDAO and
> contributors. The scaffold uses the *proposed* name
> `@sqrdao/live-translate`, semver from `0.1.0`, and is **published nowhere**
> (git or workspace resolution only). Confirm the final name/scope before
> publishing anywhere. See “Open decisions” below.

## The boundary

| The engine owns | The host owns |
| --- | --- |
| Microphone capture, resampling, PCM16, chunking | Where published utterances go |
| Voice activity detection and the privacy gate | Who is allowed to publish |
| Translation session config | Authentication and authorization |
| WebRTC transport, reconnect, session rotation | Persistence, retention, deletion policy |
| Transcript merge, turn coordination, source-language decision | Rendering |
| Write throttling and coalescing | Restart policy after a dead feed |
| Latency measurement | |

The engine decides **when** to write — throttling, coalescing and ordering stay
in the engine. The host decides **where** and **whether**.

## The three ports

A host implements exactly these three, and nothing else. Name them as such.

### 1. `CaptionSink` — where utterances go

```ts
interface CaptionSink {
  prepare(): Promise<void>                                   // purge leftovers, seed counters
  publish(u: PublishableUtterance, final: boolean): Promise<boolean> // false = write did not land
  retract(utteranceId: string): Promise<void>               // take a stale partial back down
  publishStatus(status: FeedStatus): Promise<void>          // idle|connecting|live|degraded|unavailable|closed
  authorityValid(): boolean                                  // may this host still publish?
  adoptRenewal(grant): 'renewed' | 'moved'                  // after a re-mint: same authority, or gone?
}
```

Lease identity, write sequences, expiry, document paths, rolling trim and
retention are all the host's — none of them appear in the engine.
`adoptRenewal` exists because tokens are single-use: every reconnect re-mints,
and a re-mint is the moment a host discovers the room moved on to someone else.
`'moved'` **terminates** the feed; it is never retried, and a restart policy
must not answer it either.

### 2. `LanguageDetector` — how text is classified

```ts
type LanguageDetector = (text: string) => LangTag | null   // null = abstain
```

An abstention must leave behavior exactly as if no detector had been consulted.
The bundled packs ship as **separate entry points**, not as core: another
language pair needs a different one.

| Entry point | Pair | Notes |
| --- | --- | --- |
| `@sqrdao/live-translate/lang/en-vi` | English ⇄ Vietnamese | the production pack |
| `@sqrdao/live-translate/lang/en-zh` | English ⇄ Chinese | Mandarin speech, Simplified output (`'zh'`) |
| `@sqrdao/live-translate/lang/vi-zh` | Vietnamese ⇄ Chinese | Mandarin speech, Simplified output (`'zh'`); on Gemini, Vietnamese speech in Auto came back in English (probed 2026-09-29) and only a declared VI→ZH fixed it. Declaring no longer reaches the OpenAI model: **re-probe before a VI/ZH feed** |

Chinese output is expected in Simplified script under `'zh'`. Gemini was
told so in its prompt; the OpenAI model takes no prompt, so the script it
writes is unverified until probed.

Each bundled pack also carries `detectOutput`, a translation classifier that
knows all three bundled languages. A translation it places in any language but
its session's target is dropped: a source-only host shows the speaker's words
untranslated, and a host that needs a complete pair gets nothing.

The engine still runs exactly two sessions, so a feed interprets one pair at a
time; a host picks the pack per feed.

### 3. `mintToken` — how a session is authorized

```ts
type MintToken = (target: LangTag) => Promise<TokenGrant>  // { token, sessionConfig }
```

The host's own endpoint, returning a short-lived OpenAI client secret. **The
engine never sees an API key.** Every reconnect calls this again.

Two optional seams — `createChannel?: ({ token, track }) => RealtimeChannel`
(defaults to a WebRTC session) and `audioFeed?: AudioFeed` (defaults to a
`PcmTrackFeed`) — are what the test suite replaces.

## Quickstart

```ts
import { LiveTranslateEngine } from '@sqrdao/live-translate'
import { enVi } from '@sqrdao/live-translate/lang/en-vi'

const engine = new LiveTranslateEngine({
  languages: enVi,
  sink: myCaptionSink,                     // you implement this
  mintToken: (target) =>                   // your endpoint; returns { token, sessionConfig }
    fetch('/api/token', { method: 'POST', body: JSON.stringify({ target }) }).then((r) => r.json()),
  onError: console.error,
})

// Inside the user's tap handler, BEFORE any await (iOS keeps the gesture):
engine.unlockAudioSync()
await engine.start()                        // captures the mic and opens both sessions
// …
await engine.stop()
```

On the server (Node only, `@sqrdao/live-translate/server`):

```ts
import { mintSessionToken } from '@sqrdao/live-translate/server'
import { enVi } from '@sqrdao/live-translate/lang/en-vi'

// Key in, client secret out — the key never leaves the server.
const grant = await mintSessionToken({
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.OPENAI_TRANSLATE_MODEL, // e.g. gpt-realtime-translate; verified per deployment (ADR-001)
  languages: enVi,
  target,                                    // a tag in the pack's pair, e.g. 'en' | 'vi'
})
```

### Declaring the direction

By default the engine runs both sessions and infers the speaker's language per
utterance. That is right for a two-way conversation and wrong for a talk, where
one mislabeled utterance puts a caption on the wrong side of the pair. A host
that knows which way the room is speaking declares it:

```ts
new LiveTranslateEngine({ /* … */, forcedSourceLang: 'en' })  // labels every utterance 'en'
```

This only labels captions. On Gemini the declaration was also pinned into the
session prompt; the OpenAI translation model takes no prompt, so the sessions
go on detecting the spoken language themselves.

A full, runnable host — an in-memory sink and a page that captures, translates
and renders, with browser-local transcript history and no cloud storage of
transcripts — is in [`examples/memory-host`](./examples/memory-host). Its own
test suite runs with no key. Its token server (`server.ts`) mints only for a
signed-in, admin-approved user: Firebase Auth plus a `users/{uid}` approval
record in Firestore (`api/_auth.ts`, `FIREBASE_*` in `.env.example`). Locally,
`APP_ENV=development` with no `FIREBASE_PROJECT_ID` signs you in as
`dev@localhost`; add a real `OPENAI_API_KEY` to see it translate. See its
README for the sign-in flow.

The same host is deployed on Vercel: `vercel.json` builds
`examples/memory-host` as the site, and `api/` holds its serverless functions
(`token.ts` mints, `session.ts` and `requests.ts` handle sign-in state and
admin approval, sharing `api/_auth.ts` with `server.ts`). See Deploy below.

## ADR-001 — measure, don't assume

**The realtime event shape and the model name are verified per deployment,
never assumed from the pinned version.** Gemini Live moved its protocol twice
in this code's short life (`v1alpha/authTokens` was removed, and the token
constraint field was renamed). If a fact in this README disagrees with what
the API does when you probe it, **the API wins** — correct it here rather than
leaving the fix in a commit message. Do not tune the empirically-derived
constants while porting; if one looks wrong, change it in its own commit with
its own evidence.

Verify at least, per deployment:

- the client-secret endpoint is `POST /v1/realtime/translations/client_secrets`, and which field the secret comes back in (`value`, or `client_secret`; the code reads both);
- the SDP exchange is `POST /v1/realtime/translations/calls` and events arrive on the `oai-events` data channel;
- the event names: `session.input_transcript.delta`, `session.output_transcript.delta`, `session.closed`, `error` (their shapes live in one schema, `test/support/server-events.ts`: change it first when a probe disagrees, and every fixture and parser case that no longer holds fails);
- that `zh` is accepted as an output language, and which script it writes;
- how long a translation session lasts before the server ends it (Gemini rotated every ~10 minutes).

## The OpenAI switch (2026-12-03)

Every layer above the protocol (merge, coordination, throttling, the VAD
gate, the reconnect ladder) carried over unchanged. What changed:

- **Transport.** WebRTC instead of a WebSocket: OpenAI documents WebRTC as the
  browser transport for a client secret. The gated PCM chunks are played into a
  `MediaStreamAudioDestinationNode` (`audio/track-feed.ts`), so the privacy
  gate still runs before audio leaves the device. Both sessions send that one
  track. The translated speech the model always returns is received and
  discarded.
- **No prompt.** `gpt-realtime-translate` takes no instruction, glossary or
  context. The program context (session title, speakers, glossary) and the
  prompt-pinned direction are gone; the reference host's Session details panel
  went with them.
- **No turn events.** As on Gemini in practice, idle retirement is the only
  turn boundary.
- **No resumption.** A reconnect is a fresh session; a `session.closed`
  rotates the session without spending the reconnect budget, as `goAway` did.
- **Config.** `OPENAI_API_KEY` and `OPENAI_TRANSLATE_MODEL` replace
  `GEMINI_API_KEY` and `GEMINI_LIVE_MODEL`.

## What the host must answer for itself

These are one event's answers to questions every host faces, and are
**deliberately not in the package**: the publication lease and its rules, the
operator console, any display renderer, an auto-restart policy after a dead
feed, and the retention/deletion policy. Implement them around the three ports.

## Attribution

The audio layer descends from
[`sqrdao-intern/live-translator`](https://github.com/sqrdao-intern/live-translator)
at commit `7273d39cf6c228f2445bbb0fbe3e17401f74412f` (14 July 2026). Everything
above the audio layer was written for, and hardened during, the Techcombank
Future Forum 2026 engagement, then extracted here with the event's own
identifiers, storage and console left behind.

## Open decisions

Not this code's to settle:

1. **Name, scope and home.** Proposed `@sqrdao/live-translate`, semver from
   `0.1.0`; in-repo/workspace first, split to its own repository when a second
   project actually needs it. Confirm before publishing anywhere.

Settled: **ownership and license** — MIT, copyright sqrDAO and contributors.
See [`LICENSE`](LICENSE).

## Development

```bash
npm install
npm --prefix examples/memory-host install   # knip (in verify) checks the example host too
npm run verify        # lint + typecheck + knip + test + build + API report + package shape
npm test              # the whole suite: no network, no credentials, no emulator
npm run api:update    # after an intended public API change: rewrite etc/*.api.md
```

The public API is what `src/index.ts`, `src/server/index.ts` and the
`src/lang/*` packs export, snapshotted per entry point in `etc/*.api.md`
(API Extractor). `verify` fails when a snapshot differs, so an API change
lands as a reviewed diff of those files. It also runs `knip` (unused exports,
files and dependencies) and `publint` plus `attw` over the packed package.

The suite includes property-based tests (`fast-check`, dev-only): the
reconnect ladder against a model (`test/session-ladder.property.test.ts`),
delta accumulation and the sentence cap under any delta split
(`test/transcript.property.test.ts`), and generated frame sequences through the
replay harness (`test/replay.property.test.ts`). A failure prints the shrunk
counterexample; paste it into a fixture or unit test before fixing.

### Environment variables

Copy `.env.example` to `.env`. The engine itself reads none of these; they are
for the example host's token server (`examples/memory-host/server.ts`) and the
Vercel functions in `api/`.

| Variable | Required | What it's for |
| --- | --- | --- |
| `OPENAI_API_KEY` | Yes, to translate | Mints ephemeral client secrets on the server; never sent to the browser |
| `OPENAI_TRANSLATE_MODEL` | Yes, when deployed | Realtime translation model, verified per deployment (ADR-001). `api/token.ts` refuses to mint without it; the local `server.ts` falls back to `gpt-realtime-translate` |
| `PORT` | No | Local token server port (default 3001); the example's Vite dev server proxies `/api` here |
| `APP_ENV` | No | `development` allows the localhost-only stub token and the `dev@localhost` sign-in. Never set it in a deployed environment |
| `FIREBASE_PROJECT_ID` | Yes, when deployed | Firebase project for sign-in and the `users/{uid}` approval records |
| `FIREBASE_API_KEY` | Yes, when deployed | Firebase web app config (public, not a secret) |
| `FIREBASE_AUTH_DOMAIN` | Yes, when deployed | Firebase web app config |
| `FIREBASE_APP_ID` | Yes, when deployed | Firebase web app config |

A deployment missing any `FIREBASE_*` value admits nobody (`api/_auth.ts`).

## Deploy

What the repo defines:

- **Vercel:** `vercel.json` builds `examples/memory-host` (`npm --prefix examples/memory-host ci && npm --prefix examples/memory-host run build`), serves `examples/memory-host/dist`, and deploys `api/` as serverless functions. The Vercel project is connected through its git integration: pushes to `main` deploy to production and pull requests get preview deploys. Set the variables above in the Vercel project, without `APP_ENV`.
- **Firestore rules:** `firestore.rules`, wired in `firebase.json`, deploy separately with `firebase deploy --only firestore:rules` (default project in `.firebaserc`).
- **CI:** `.github/workflows/ci.yml` runs `npm run verify` and the memory host's typecheck. It does not deploy.


### Progressive captions and latency diagnostics

Set `allowSourceOnly: true` on `LiveTranslateEngine` to publish recognized
speech before its translation. `translated: ''` means translation is pending
(or unavailable when `final` is true). Render a pending label and update the
same `utteranceId` when translation arrives. Existing hosts retain bilingual-only
publication by default; the memory host enables progressive captions.

A source-only preview gives delayed output 2.5 seconds after the last input
fragment, bounded by the 10-second utterance age cap. New input after a
1.5-second input pause starts a separate caption, so a skipped translation does
not pair the next phrase's translation with both phrases. The source sentence
cap waits for translation too. These are timing heuristics: without protocol
alignment IDs, delayed input can be mistaken for a new phrase and output after
retirement can still belong to a later utterance.

`partialSegmentIntervalMs` controls partial sink writes (default 250 ms; the
memory host uses 100 ms). Finals bypass the interval. Remote sinks should choose
a cadence suited to their write cost; audio remains in 100 ms chunks. The
800 ms turn silence is now the engine's assumption only: the OpenAI translation
session has no endpointing setting.

`onLatency` reports `captureToFirstRecognition` and `captureToFirstTranslation`
per target alongside the existing first-text and text-to-publication figures.
Snapshots include windowed p50/p95, all-time worst, and count, reset at start.
Both capture metrics start at the first delivered voiced chunk, so they include
speaking time and exclude prior device/capture buffering. Translation measures
first output text, which may be an echo; silent targets have no sample. Unmatched
speech runs retain their onset and can overstate the next sample. When a target
produces output, its peer's translation arm for the same run is cleared because
the pinned protocol emits output only on the translating target. This prevents
ordinary direction switches from inheriting the prior speaker's onset. These are
not speech-end-to-response or screen-paint measurements. Publication timing
includes socket decode/queueing through sink completion, not a remote display.

For a live comparison, replay the same EN/VI recordings at real-time speed:
short phrases, natural pauses, continuous speech, names/numbers, quiet voices,
and background noise. Record recognition and output p50/p95 plus missing words,
translation errors, and utterance alignment. Compare 250 vs 100 ms publishing
first. Test 500/650/800 ms endpointing only after decoupling speech-run detection
from the 600 ms local gate hangover; changing the silence constant alone is unsafe.
Model-specific recognition adapters and endpoint tuning require separate live
benchmarks; fixture tests do not establish provider latency or accuracy.
