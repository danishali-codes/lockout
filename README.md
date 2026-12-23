# Lockout

**Buzz first or sit it out.**

Lockout is a quiz night game for one TV and everyone's phone, built with React, Vite, Tailwind CSS, and PocketBase. The host runs the board, the TV displays questions and live scores, and each team buzzes in (or submits answers) from their phone. Buzzers stay locked until the host opens them, and the server decides who got in first.

## Features

### Core gameplay
- **Fair server-ordered buzzing**: each buzz is recorded on PocketBase with server timestamps so phone clocks never matter and simultaneous buzzes are never lost. The server checks every buzz, answer and wager against the game state (open buzzers, round, timers, locks, eliminations, wager caps) and rate limits taps.
- **Team PINs**: each team joins on its phones with its own PIN (or a per-team QR code). A game code only opens the room; it never lets someone play as a team. See [SECURITY.md](SECURITY.md).
- **TV board & Host dashboard**: live scores, question reveal, buzz queue with time gaps, **Undo** last score change (persisted across reloads), and manual score adjustments.
- **Wildcard tiles**: host marks hidden tiles on the board; the choosing team wagers and plays alone.
- **All In**: final wagering round where every team submits a hidden wager on their phone and the TV reveals results one by one, lowest score first.
- **Game over screen**: podium/final standings on the TV and finish placement on phones.

### Rules, modes & question types
- **Per-game rules**: configurable wrong-answer penalties (`full`, `half`, `none`), steal/pass to the next team in the buzz queue, point multipliers, custom row values, and Wildcard / All In enable toggles and wager caps.
- **Alternate game modes**: **Classic**, **Rounds** (multi-round with doubled values), **Elimination** (eliminate lowest-scoring team each round), **Speed Round** (auto buzz timer), **Solo** (single-screen play), and **Tiebreaker** questions.
- **Question types**: standard **Buzzer**, **Multiple Choice**, **Typed Answer** (fuzzy matching), and **Estimation** (closest-number winner), with host auto-scoring.
- **Media questions**: attach uploaded files or external URLs for **image**, **audio**, and **video** rounds.
- **Question timers**: buzz-window and answer countdown timers synced to TV and phones, with pause, resume, and clear controls.

### Host tools, teams & content library
- **Host controls**: pause/resume game, lock or kick individual teams, reopen answered tiles, edit question/answer text mid-game, keyboard shortcuts (`?` to view), and **Co-Host Link** sharing (backed by secret codes in `game_cohosts`).
- **Teams**: custom team emojis, colors, and member lists, plus optional **phone self-registration** with host approve/reject queue.
- **Board builder & Content library**: create categories/questions/templates, tag & filter the question library, duplicate/clone templates, import/export full boards as **CSV** or **JSON** (with validation preview), or import packs from **Open Trivia DB**.
- **Game history & stats**: completed games record final standings to `game_history`, powering an all-time team leaderboard and CSV export on `/history`.

### Display, accessibility, ops & PWA
- **Themes & branding**: custom game title, accent color, logo URL, and light/dark TV theme with background styles.
- **Sound & effects**: built-in audio cues (buzz, wildcard, All In reveal) with host and TV mute controls synced via settings.
- **Spectator view & accessibility**: dedicated `/watch` route, large-text mode (125%), Okabe-Ito colorblind-safe palette, ARIA live-region announcements, and language switching (English, Español, Français).
- **Sharing & PWA**: QR code join modal on host and TV, password reset flow on `/login`, Open Graph / Twitter cards for shared links, offline shell service worker (`sw.js`), and installable PWA manifest.
- **Automatic reconnection**: phones, TV, and host show a "Reconnecting…" badge on network drops or sleeping screens and refetch live state when back online.

## Routes

| Route | Purpose |
| --- | --- |
| `/login`, `/register` | Host authentication and password reset |
| `/` | Game setup, team manager, content library, import/export (host) |
| `/history` | Completed games log, team leaderboard, CSV export (host) |
| `/game` | Player join page (enter game code) |
| `/game/:uniqueID` | Phone buzzer / answer / wager client (join with a team PIN; `#pin=` in team QR links) |
| `/game/:uniqueID/board` | TV board display |
| `/game/:uniqueID/watch` | Read-only spectator view |
| `/game/:uniqueID/host` | Host dashboard (co-host links add `#cohost=<code>`) |
| `/game/:uniqueID/solo` | Single-screen solo mode |

## Brand

| Token | Value |
| --- | --- |
| Signal orange (accent) | `#FF5A1F` |
| Charcoal (background) | `#1C1C1E` |
| Off-white (text) | `#F4F1EA` |

## Getting started

```bash
npm install
npm run dev
```

Open the URL Vite prints (usually `http://localhost:5173`). Set `VITE_PB_URL` in `.env` to your PocketBase server URL (see `env-sample`).

## Tests

```bash
npm test        # unit tests (Vitest)
npm run e2e     # end-to-end tests (Playwright) against a throwaway local PocketBase
npm run lint    # ESLint
npm run build   # TypeScript check + production Vite build
```

`npm run e2e` runs `scripts/test-pb.mjs`, which downloads PocketBase into `.pb/` (gitignored; set `PB_VERSION` to pick a version), starts it on a free port with a temporary data directory, creates a superuser, runs `init-db.mjs --sync-rules` and `seed-test.mjs`, starts Vite against it, runs Playwright, and tears everything down. It never touches a real server. `npm run pb:test` starts the same throwaway PocketBase and leaves it running so you can inspect it locally (`Ctrl+C` to stop).

The seeded test host is `host@lockout.test` / `lockout-host-password`, with four teams and a `"Test Board"` template.

CI (`.github/workflows/ci.yml`) runs build, lint, unit tests, and E2E tests on every pull request and push to `main`.

## Database setup and upgrades

The app expects a PocketBase (`v0.23+`) server **with the Lockout hooks** from `pb_hooks/` copied into its `pb_hooks` directory (they validate player actions and keep answers secret; see SECURITY.md). `scripts/init-db.mjs` refuses to run until it can see them. It creates or upgrades all collections (`users`, `teams`, `question_categories`, `questions`, `game_templates`, `games`, `game_cohosts`, `buzzes`, `wagers`, `answers`, `team_registrations`, `game_boards`, `game_secrets`, `team_sessions`, `game_history`), fields, indexes, access rules and rate limits, and enables the batch API:

```bash
PB_URL=https://pb.example.com PB_SUPERUSER_EMAIL=... PB_SUPERUSER_PASSWORD='...' \
  node scripts/init-db.mjs --dry-run --sync-rules   # preview
PB_URL=https://pb.example.com PB_SUPERUSER_EMAIL=... PB_SUPERUSER_PASSWORD='...' \
  node scripts/init-db.mjs --sync-rules             # apply
```

Re-running is safe: it only adds missing collections, fields, and indexes and never deletes existing data or alters existing field types. The production upgrade order (hooks first, backup, rollback) is in [NOTES.md](NOTES.md). Access rules on existing collections are only updated when `--sync-rules` is passed (otherwise warnings are printed). It also backfills `games.host` for pre-v2 games from their template owner.

## How buzzing and co-hosting work

- **Buzzers**: Each buzz is a record in `buzzes` (`game`, `team`, `round`, server `created`) with a unique index on `(game, round, team)`. Opening, clearing, or advancing from buzzers atomically increments `games.buzzRound` (`buzzRound+`). Phones buzz through `POST /api/lockout/buzz` with their team session; the server only records it while buzzers are open, for the current round, for a team that may play. Nobody can edit or delete buzzes. Order is sorted by server `created, id`.
- **Co-hosts**: Clicking **Co-Host Link** creates (or reuses) a secret code in `game_cohosts`, which only the primary `game.host` can read. Sharing `/game/:uniqueID/host#cohost=<code>` lets a co-host run the board, timers, buzzers, scoring, wagers, answers and team requests via the `x-cohost-code` request header, without exposing the code on public `games` records or in server logs, and without allowing ownership changes/deletion.

## Contribution

Contributions are welcome! Please feel free to submit a Pull Request.
