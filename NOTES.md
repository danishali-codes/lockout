# Lockout Engineering & Release Notes

## Current release summary (v2 + feature tracks 1–13 + stabilization)

All v2 phases, all 13 post-v2 feature tracks, Open Graph metadata, and the reliability/bug-fix pass are complete on `main`:

- **v2 foundation**: Vitest + Playwright + throwaway PocketBase test harness, fair server-ordered `buzzes` collection, host/owner-locked PocketBase permissions, CSV/JSON board import & export, Undo, manual score adjust, Wildcard, All In, Game Over, and automatic live reconnection.
- **Post-v2 feature tracks (`feat/01`–`feat/13`)**:
  1. Per-game rules settings (wrong-answer penalty, steal/pass, point multiplier, custom row values, Wildcard/All In toggles & wager caps)
  2. Question timers (buzz window & answer countdown with pause/resume/clear)
  3. Media questions (image, audio, video upload & URL)
  4. Themes & branding (custom title, accent color, logo, light/dark TV theme, background style)
  5. Sound & effects (audio cues with synced host/TV mute controls)
  6. Question types (multiple choice, typed answer, estimation with auto-scoring)
  7. Team customization (emoji, color, members) & phone self-registration with host approval
  8. Host tools (pause/resume, lock/kick team, reopen tile, inline edit Q/A, keyboard shortcuts, co-host link)
  9. Game history, all-time team leaderboard, and CSV export (`/history`)
  10. Content library (tags, search/filter, template duplicate/clone, Open Trivia DB import)
  11. Alternate game modes (rounds, elimination, speed round, solo `/solo`, tiebreaker)
  12. Spectator `/watch` view, large-text mode, colorblind-safe palette, ARIA live region, and i18n (EN/ES/FR)
  13. Admin/ops & PWA (password reset, buzz rate-limit guard, QR join modal, service worker + manifest)
- **Stabilization & audit pass**:
  - End-to-end **Co-Host** support via a host-only `game_cohosts` collection and `x-cohost-code` header rules (keeping secret codes off world-readable `games` records).
  - Tightened `answers` access rules so answers require an active unrevealed question/round and stay hidden from other players until reveal (phones track their own submission locally).
  - Enforced `wildcardEnabled` and `allInEnabled` settings on `GameHost`.
  - Fixed `GameHost` keyboard-shortcut listener re-binding on every render and synced active tile across primary host and co-host.
  - Added load-error + Retry screens to `GameBoard` and `BuzzerPage`, error handling on team self-registration, double-submit guards on `Login`/`Register`, fetch error surfacing on setup pages, bounded round pruning in `useBuzzes`, and removed unused UI components/dependencies.
  - Fixed Playwright E2E strict-mode collisions (duplicated `"Test Board"` cleanup + exact option matcher, and TV heading/answer locators vs the `sr-only` ARIA live region).

## Production upgrade, in this order

Run this when no game is active.

1. **Back up** PocketBase (copy `pb_data`, or create a backup from the PocketBase admin UI).
2. **Dry run** against production:
   ```bash
   PB_URL=https://pb.danishali.dev PB_SUPERUSER_EMAIL=... PB_SUPERUSER_PASSWORD='...' \
     node scripts/init-db.mjs --dry-run --sync-rules
   ```
   Verify the planned additions/updates:
   - Collections: `users`, `teams`, `question_categories`, `questions`, `game_templates`, `games`, `game_cohosts`, `buzzes`, `wagers`, `answers`, `team_registrations`, `game_history`.
   - New fields on `teams` (`color`, `emoji`, `members`), `questions` (`tags`, `media`, `mediaUrl`, `mediaType`, `questionType`, `options`), and `games` (`host`, `buzzRound`, `scoreHistory`, `wildcards`, `wildcard`, `allInPhase`, `allIn`, `gameOver`, `paused`, `lockedTeams`, `cohostCode`, `round`, `eliminatedTeams`, `tiebreaker`, `settings`, `passedTeams`, `timerEndsAt`, `timerType`, `timerPausedRemaining`).
   - Rule updates on collections (notably `games`, `game_cohosts`, `wagers`, `answers`).
3. **Apply** (same command without `--dry-run`). `--sync-rules` is required so updated access rules are applied to existing collections.
4. **Verify idempotency**: run once more; every collection should report `already up to date`.
5. **Deploy** the frontend from `main` (Vercel auto-builds on merge).
6. **Smoke test**: log in, start a game, open TV + phone + co-host link, buzz, score, and verify history on `/history`.

### Deprecated fields safe to remove later in PocketBase admin UI
Once no older clients remain deployed, these unused legacy fields can be removed:
- `games.buzzerQueue` (replaced by `buzzes`)
- `games.cohostCode` (replaced by the host-only `game_cohosts` collection)
- `users.isSuperuser` (no longer read by any rule; PocketBase `_superusers` is used instead)

---

## Architecture notes (v2 foundation)

### Test harness
- Vitest (`npm test`) and Playwright (`npm run e2e`).
- `scripts/test-pb.mjs` runs a throwaway PocketBase (`v0.29.3` by default, override with `PB_VERSION`) from `.pb/`, runs `init-db.mjs --sync-rules` and `seed-test.mjs`, then runs the given command against it.
- `seed-test.mjs` creates a test host account (`host@lockout.test` / `lockout-host-password`), four teams, and `"Test Board"` with `user` set.
- GitHub Actions workflow `.github/workflows/ci.yml` runs build, lint, unit tests, and E2E tests.

### Buzzer
- `buzzes` collection (`game`, `team`, `round`, `created`) with unique index on `(game, round, team)`.
- `games.buzzRound` increments atomically (`buzzRound+`) whenever the host opens, resets, or moves on from buzzers.
- Server `created` timestamp (ties broken by `id`) determines buzz order; phones never send client timestamps.

### Permissions
- PocketBase `_superusers` bypass rules automatically; rules never reference `users.isSuperuser`.
- `users`: create/update reject `isSuperuser`; list is self-only; view requires login (template author names).
- `games`: create requires `host = @request.auth.id`; update allows host (cannot reassign `host`) or a valid `x-cohost-code` header matching `game_cohosts` (cannot set `host` or `cohostCode`); delete is host-only.
- `game_cohosts`: host-only CRUD so secret co-host codes are never readable by guests or other users.
- `teams`, `question_categories`, `questions`, `game_templates`: owner-only writes; cannot spoof or transfer `user`.
- `wagers`: phones create during `allInPhase = "wager"`; readable only by host/co-host until `reveal`/`done`.
- `answers`: phones create only for the active unrevealed question/round; readable only by host/co-host until `showAnswer = true`.

### Reconnecting
- `src/hooks/useLiveConnection.ts` tracks PocketBase `PB_CONNECT`, browser `online`/`offline`, and tab `visibilitychange`.
- `useGameSubscription` uses listener-specific unsubscribe to avoid racing concurrent subscriptions.
- Phones persist team selection, All In wagers, and submitted answers in `localStorage`.

### Portfolio media refresh
- `SCREENSHOTS=1 npm run e2e -- e2e/screenshots.spec.ts` regenerates portfolio screenshots.
- `DEMO_VIDEO=1 npm run e2e -- e2e/demo-video.spec.ts` re-records demo videos (requires `ffmpeg`).
- Run the two specs separately because both seed the same game code.

---

## Open questions & trade-offs
- **PocketBase version**: Tests target `v0.29.3`; rules rely on `v0.23+` features (`:isset`, `?=`, `buzzRound+`, autodate, `*_via_*` back-relations, `@request.headers.*`, unique indexes).
- **Game enumeration**: `games` is listable so phones can join by `uniqueID` without logging in (PocketBase rules cannot require a specific filter). Guests cannot write to `games` or read `game_cohosts`.
- **Private templates on logged-out TV / phones**: A private template's questions cannot be fetched by a logged-out TV or phone (so answers aren't leaked to guests). Opening the TV in the host's logged-in browser works for classic boards; for MC/typed/estimation rounds on phones, mark the template public.
- **All In question visibility**: `games.allIn` stores the All In question/answer on the game record, similar to public board questions.
- **No per-team auth**: Anyone with a game code can buzz as any team in that game (by design for frictionless party play).
