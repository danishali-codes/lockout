# Lockout security model

Lockout is built for untrusted players on the public internet. This page says
what the server enforces, where, and what is still a known limitation.

## Trust boundary

Browsers are untrusted. Everything that decides who may see or do what runs in
PocketBase: collection access rules (`scripts/init-db.mjs`) and server hooks
(`pb_hooks/lockout.pb.js`, logic in `pb_hooks/lockout/lib.js`). No superuser
credential ever reaches a browser.

| Who | How they prove it | What they can do |
| --- | --- | --- |
| Host | PocketBase login, `games.host = auth.id` | Everything in their own games |
| Co-host | Secret code (80 bits) from `game_cohosts`, sent as `X-Cohost-Code` | Run one game; can't delete it or change its host |
| Team (phone) | Session token from `POST /api/lockout/join` with the team's PIN, sent as `X-Lockout-Team` | Buzz, answer, wager for that one team in that one game |
| TV / spectator / anyone in the room | The game code, sent as `X-Lockout-Game` | Read the room's redacted state, nothing else |

A game code **locates** a room. It never authorizes acting as a team.

## Reads: no enumeration, no leaks

- `games`, `teams`, `buzzes`, revealed `answers` and revealed `wagers` are only
  returned when the request carries the exact game code header (REST, `expand`
  and realtime subscriptions alike). Without it, lists are empty and views 404,
  so games can't be listed or crawled. Codes are 6 characters from a 32-letter
  alphabet (about 10⁹ codes) and requests are rate limited.
- The full board (prompts and answers) is copied into `game_boards` when a game
  starts. That collection, `game_secrets` (team PINs) and `team_sessions` have
  no API rules at all: only the server reads them.
- Clients see `games.publicBoard` (categories, values, opaque tile ids) and
  `games.reveal`, which the server recomputes on every save: the active prompt
  (a Wildcard prompt only after the wager is locked) and the answer only after
  the host reveals it.
- An `onRecordEnrich` hook strips host-only data from every game record a
  non-host receives: Wildcard tiles, undo history (it contains old All In
  state), the template id, the host id, legacy `cohostCode`, the All In question
  (until the question phase), answer (until the first reveal) and each team's
  result and wager (until that team is revealed), and the tiebreaker answer.
  Redaction runs per subscriber, so the host's realtime stream still has
  everything.
- Library collections (`questions`, `question_categories`, `game_templates`)
  require a login. Games never read the library from TV or phones, so private
  boards work everywhere without being shared.
- Only a SHA-256 hash of each team session token and registration secret is
  stored (`hidden` fields).

## Writes: server-authoritative play

Guests can't create `buzzes`, `answers`, `wagers` or `team_registrations`
records directly (their `createRule` is superuser-only). Phones use these
routes, which check the session and the game state:

| Route | Checks |
| --- | --- |
| `POST /api/lockout/join` | Game exists and isn't over; PIN matches a team in it. 10 wrong PINs per game per IP (60 per game) in 5 minutes, then 429 |
| `POST /api/lockout/buzz` | Session valid; not paused/over; team not locked, eliminated or already passed; buzzers open; current round; buzz timer not expired; one buzz per team per round (unique index); 10 taps per 5 s per session |
| `POST /api/lockout/answer` | As above, plus: the active question, not a buzzer question, not revealed, answer timer not expired, ≤200 characters, a listed option for multiple choice, a number for estimation, one answer per team (idempotent retry) |
| `POST /api/lockout/wager` | All In wager phase; whole number from 0 to the cap (score, or top tile value with "score or top"); not eliminated; one per team |
| `POST /api/lockout/registrations` | Self-registration enabled; not paused/over; name ≤40 characters, colours validated, ≤12 members; 5 requests per game per IP per 10 minutes; ≤30 pending per game |
| `GET /api/lockout/registrations/{id}` | Secret from the request; hands out exactly one team session after approval |

Host and co-host routes (`/api/lockout/games/{code}/...`) require the host's
login or a valid co-host code: full board, edit a question, team PINs, rotate a
PIN, approve/reject a registration (the server creates the team, owned by the
host, so co-hosts can approve too), and atomic score changes.

Hosts still update the game record through the REST API (they are trusted for
their own game), but the server:

- refuses changes to `uniqueID`, `template`, `publicBoard`, `reveal`, `rev` and
  `cohostCode`, and teams that the host doesn't own;
- rejects a stale save (`X-Lockout-Rev` older than the record) with 409, so a
  host and co-host never silently overwrite each other; the client retries once
  against the fresh game;
- applies score changes as deltas in a transaction (`POST .../scores`), so
  simultaneous scoring from two screens always adds up, and keeps undo history
  server-side.

## Sessions

- Tokens are 48 random characters, kept in the phone's `localStorage`, sent in a
  header, never put in a URL.
- Team QR codes and co-host links carry their secret in the URL **fragment**
  (`#pin=...`, `#cohost=...`), which browsers never send to servers or logs; the
  app reads it once and removes it from the address bar. Old `?cohost=` links
  still work.
- Sessions are revoked when the team is removed from the game, when the host
  gives the team a new PIN, when the phone taps "Switch team", and when the game
  ends. Revoked and idle sessions are deleted after 7 days.

## Abuse prevention

- PocketBase's built-in per-IP rate limiter is enabled by `init-db.mjs` with
  rules for `/api/lockout/join`, registrations, all Lockout routes, auth, record
  creation, account sign-up (5 a minute), password-reset, verification, OTP and
  email-change mails (3 a minute), batch and the API overall (venue Wi-Fi shares one IP, so the general
  limit is generous). Per-game and per-session limits are enforced in the hooks.
- Lockout routes cap request bodies at 16 KB.
- The web app sends `Content-Security-Policy`, `X-Frame-Options: DENY`,
  `X-Content-Type-Options`, `Referrer-Policy` and `Permissions-Policy`
  (`vercel.json`).

## Data and privacy

What Lockout stores, and for how long:

| Data | Who can read it | Kept |
| --- | --- | --- |
| Host accounts (email, password hash) | The account owner and PocketBase superusers | Until the account is deleted |
| Question packs and media | Owner; public packs to any signed-in user | Until deleted by the owner |
| Games, team names and member names | The host, co-hosts and anyone with the room code | Until the host deletes the game |
| Buzzes, answers and wagers | Anyone with the room code (redacted until revealed) | With the game (deleting a game cascades) |
| Team sessions (hashed tokens) | Server only | Revoked at game end; deleted after 7 idle days |
| Rate-limit counters | Server memory | A few minutes |

- Players never create an account. Team member names are optional free text, so
  tell players not to enter anything they wouldn't show on the TV.
- No analytics or third-party scripts are loaded; the CSP blocks them.
- How long finished games are kept is an owner decision. Until one is chosen,
  hosts delete games from `/history`. A retention job can be added to
  `pb_hooks/lockout.pb.js` beside the session clean-up once a period is chosen.
- Password reset and email verification need SMTP set in PocketBase
  (Settings → Mail settings). Without it, reset emails are not sent.

## Tests

`e2e/security.spec.ts` attacks the API directly: no token, wrong game, wrong
team, revoked token, stale round, concurrent buzzes/answers/scores, hidden data
through list/get/expand/realtime, PIN brute force and rate limits, oversized
bodies, server-managed fields, other users' teams and private boards.
`e2e/permissions.spec.ts`, `e2e/buzzer.spec.ts` and `e2e/upgrade.spec.ts` cover
ownership, buzzing and the schema upgrade (including a backup/restore rollback).
`e2e/accessibility.spec.ts` runs an axe WCAG 2.1 AA scan on every screen and a
keyboard-only join and buzz. CI also runs the core flows on WebKit (iPhone) and
Firefox, and fails on high or critical runtime dependency advisories.

## Known limitations

- **Public question packs are public.** A pack marked public is readable by any
  signed-in user, so a player who knows a prompt could search for its answer.
  Use private boards for competitive games.
- **Anyone with a team's PIN plays as that team.** Show each PIN only to its
  team; use "New PIN" if one leaks (it signs out every phone on the old PIN).
- **The host is trusted** with their own game (scores, reveals, teams).
- **Media files are not access-controlled.** Uploaded question media is served
  by URL like any PocketBase file. URLs are unguessable and only revealed with
  the prompt, but anyone who has one can share it.
- **Rate limits are per IP.** Behind a proxy, PocketBase must be told which
  header carries the client IP (see NOTES.md), or every request looks like it
  comes from the proxy.
