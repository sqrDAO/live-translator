# Live-frame fixtures

Each `*.jsonl` file is one scenario: a sequence of records replayed through a
real engine behind stub sockets on a fake clock (`test/support/replay.ts`).

A record is one JSON object per line:

- `{ "atMs": <n>, "target": "<lang>", "frame": { … } | [ … ] }` — deliver an
  OpenAI translation event (or several, in order) to that target's open
  channel at `atMs` on the fake clock. `frame` is the raw shape
  `parseLiveMessage` reads: `session.input_transcript.delta` (the source),
  `session.output_transcript.delta` (the translation), `session.created`,
  `session.closed`, `error`. The fixtures were first authored as Gemini Live
  frames and converted when the engine moved to OpenAI (2026-12-03).
  Every frame is validated against the server-event schema in
  `test/support/server-events.ts` (`test/event-contract.test.ts`); a fixture
  the schema rejects fails the suite. The schema follows the reference's
  required fields, so every frame carries an `event_id`, and a
  `session.created` / `session.updated` carries a `session` with `id`, `type`,
  `model`, `audio` and `expires_at` — even where the parser ignores them.
- `{ "atMs": <n>, "close": { "target": "<lang>", "code": <n> } }` — a
  server-initiated close of that target's socket.
- `{ "atMs": <n>, "reopen": { "target": "<lang>" } }` — open the channel a
  backed-off reconnect created for that target (the reconnect *landing*).

Lines starting with `#` are comments; blank lines are ignored.

## The DEC-09 rule: no fixture is recorded from a real session

Raw session events are spoken content. These fixtures are **authored** from the
protocol facts written into `engine.ts`, `session/live-session.ts`,
`transcript/merge.ts` and `transcript/coordinator.ts` — never captured from a
room. Authored fixtures are weaker evidence than recorded ones, and that gap is
accepted deliberately (ADR-001): the rehearsal, not the suite, is where the
model's real frames are confirmed. A recorder that wrote down what people said
in a room would be a different artifact under a different policy.

## The scenarios

| File | What it pins |
| --- | --- |
| `delta-accumulation.jsonl` | Incremental deltas accumulate into one sentence, not three. |
| `direction-flip.jsonl` | A flipped session is labelled by its transcript (`sourceLang: vi`), not by echo inference. |
| `idle-retirement.jsonl` | With no turn-complete event, each idle gap publishes one utterance and opens the next. |
| `sentence-cap.jsonl` | A gapless run is capped at three sentences. |
| `session-closed-rotation.jsonl` | `session.closed` rotates the session without spending the reconnect budget, and the replacement publishes. |
| `setup-frame-close.jsonl` | A channel that opens and closes at once stays bounded at the attempt ceiling. |
