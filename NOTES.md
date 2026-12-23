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

This release moves player actions behind server hooks and locks down the
collection rules (see SECURITY.md). The new frontend, the hooks and the new
rules only work together, and the old frontend's phones can't buzz under the
new rules, so do it in one maintenance window with no game running.

1. **Back up** PocketBase: Dashboard → Settings → Backups → "Initialize new
   backup" (or stop PocketBase and copy `pb_data`). Download the backup.
2. **Check the version**: PocketBase v0.23 or newer with the default binary
   (JS hooks are built in). Tests run on v0.29.3; prefer that or newer.
3. **Deploy the hooks**: copy `pb_hooks/lockout.pb.js` and the
   `pb_hooks/lockout/` folder into the server's `pb_hooks` directory (next to
   `pb_data` by default, or wherever `--hooksDir` points) and restart
   PocketBase. Check: `curl -i https://pb.example.com/api/lockout/session`
   must answer **401** (404 means the hooks aren't loaded).
4. **Client IPs for rate limiting**: if PocketBase is behind a proxy or CDN,
   set Dashboard → Settings → Application → "User IP proxy headers" to the
   header your proxy sets (`X-Forwarded-For`, or `CF-Connecting-IP` behind
   Cloudflare). Without it every request looks like it came from the proxy
   and the per-IP limits will throttle everyone together.
5. **Dry run**:
   ```bash
   PB_URL=https://pb.example.com PB_SUPERUSER_EMAIL=... PB_SUPERUSER_PASSWORD='...' \
     node scripts/init-db.mjs --dry-run --sync-rules
   ```
   Expect: new collections `game_boards`, `game_secrets`, `team_sessions`; new
   fields `games.publicBoard`, `games.reveal`, `games.rev` and
   `team_registrations.secretHash`, `.team`, `.claimed`; rule updates on most
   collections; rate limits; snapshots for existing games.
6. **Apply** (same command without `--dry-run`). `--sync-rules` is required.
   It refuses to run if step 3's check fails (`--skip-hooks-check` overrides,
   don't). It also moves any co-host code left in `games.cohostCode` into
   `game_cohosts` and builds board snapshots for existing games (keeping their
   question ids, so a game in progress carries on).
7. **Verify idempotency**: run it again; every line should say
   `already up to date` and nothing should start with `~` or `+`.
8. **Deploy** the frontend from `main` (Vercel builds on merge). It also adds
   security headers (`vercel.json`); if PocketBase is not on `https:`, adjust
   `connect-src` in the CSP.
9. **Smoke test**: log in, start a game, open the TV, join a phone with a team
   PIN from the host screen (and with its QR), buzz, answer an MC question,
   score from host and co-host, approve a phone team request, run All In, end
   the game, and check `/history`.

**Before a public launch**, also:
- Set SMTP in PocketBase (Settings → Mail settings) so password resets and
  verification emails are sent.
- Decide the public domain. `index.html` still points `canonical`, `og:url`
  and `og:image` at `jeopardy.danishali.dev`; update them with the DNS change.
- Decide how long finished games are kept (see SECURITY.md, Data and privacy).
- Watch PocketBase logs (Dashboard → Logs) for 429s and 5xx during the first
  games; there is no other monitoring.

**Rollback**: restore the step 1 backup (Settings → Backups → Restore; it
restarts PocketBase), remove the two hook files and restart, and redeploy the
previous frontend. `e2e/upgrade.spec.ts` rehearses backup → upgrade → restore.

### Deprecated fields safe to remove later in PocketBase admin UI
Once no older clients remain deployed, these unused legacy fields can be removed:
- `games.buzzerQueue` (replaced by `buzzes`)
- `games.cohostCode` (replaced by the host-only `game_cohosts` collection; init-db moves any value it finds and the hooks never return it)
- `users.isSuperuser` (no longer read by any rule; PocketBase `_superusers` is used instead)

---

## Architecture notes (v2 foundation)

### Test harness
- Vitest (`npm test`) and Playwright (`npm run e2e`).
- `scripts/test-pb.mjs` runs a throwaway PocketBase (`v0.29.3` by default, override with `PB_VERSION`) from `.pb/` with the repo's `pb_hooks/` (override with `PB_HOOKS_DIR`), runs `init-db.mjs --sync-rules` and `seed-test.mjs`, switches the per-IP rate limiter off (all tests share one IP; `PB_RATE_LIMITS=1` keeps it on, and `e2e/security.spec.ts` turns it on to test it), then runs the given command against it.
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
- `games`, `teams`, `buzzes`: readable only with the exact game code in `X-Lockout-Game` (or by the host). Server hooks redact host-only game fields for everyone else.
- `buzzes`, `answers`, `wagers`, `team_registrations`: created only by the server routes in `pb_hooks/` for a team session (see SECURITY.md).
- `wagers`: readable by host/co-host, or in the room from the reveal on (each amount hidden until that team is revealed).
- `answers`: readable by host/co-host, or in the room once `showAnswer = true`.
- `game_boards`, `game_secrets`, `team_sessions`: server only.
- `questions`, `question_categories`, `game_templates`: public ones need a login to read.

### Reconnecting
- `src/hooks/useLiveConnection.ts` tracks PocketBase `PB_CONNECT`, browser `online`/`offline`, and tab `visibilitychange`.
- `useGameSubscription` uses listener-specific unsubscribe to avoid racing concurrent subscriptions.
- Phones persist their team session token (per game code), All In wagers, and submitted answers in `localStorage`, and re-check the session after every reconnect.
- Host screens send the game revision with every save; a 409 means a co-host saved first, and the hook retries once on the fresh record. Scores change through the server (`/scores`), so they never conflict.

### Portfolio media refresh
- `SCREENSHOTS=1 npm run e2e -- e2e/screenshots.spec.ts` regenerates portfolio screenshots.
- `DEMO_VIDEO=1 npm run e2e -- e2e/demo-video.spec.ts` re-records demo videos (requires `ffmpeg`).
- Run the two specs separately because both seed the same game code.

---

## Open questions & trade-offs
- **PocketBase version**: Tests target `v0.29.3`; rules and hooks rely on `v0.23+` features (`:isset`, `?=`, `buzzRound+`, autodate, `*_via_*` back-relations, `@request.headers.*`, unique indexes, JS hooks with `onRecordEnrich`).
- **Security model**: see SECURITY.md (room-code reads, team PIN sessions, server-side play rules, redaction, rate limits) and its known limitations.
- **Public packs**: questions in a public pack are readable by any signed-in user. Use private boards for competitive games; they work on every screen.
