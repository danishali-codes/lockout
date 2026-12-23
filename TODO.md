# Lockout launch checklist

Status: **P0 engineering work done in the security PR (branch claude/project-thread-qcwepo); release gates in P2 remain with the owner**. Launch scope confirmed by the owner: public internet, with privacy and anti-cheat required. Audit of main on 2026-12-23. Existing feature suite, CI, and disposable PocketBase migration harness are in place (see NOTES.md). No production changes, DNS changes, merges, or production smoke tests are authorized in this pass.

## P0 — launch blockers

- [x] Establish a green baseline: npm ci, npm run build, npm run lint, npm test, npm run e2e (isolated PocketBase). Baseline main CI and the checklist PR's initial CI passed; investigate any later failure before merging.
- [x] Isolate testing (#28, merged): reject non-loopback PocketBase in Playwright config and API helpers; make example environment safe by default. No test may use real data or credentials.
- [x] Fix public game privacy/fairness: games are enumerable; public question records expose answers and games.allIn exposes the final answer. Private templates cannot load on unauthenticated TV/phones. Design a scoped, redacted per-game read model; test private/public boards, pre-reveal secrecy and correct reveal, including spectators and cohosts.
- [x] Enforce server-side play eligibility: current buzz/answer rules do not check paused/game-over/locked team state; registration creation does not check allowSelfRegistration. Enforce the intended lifecycle (including cohosts, registration, deadlines and wager phases), with direct API rejection tests.
- [x] Replace anonymous team impersonation with per-team join credentials, scoped/private submission reads, rate limiting and replay protection; test cross-team/game abuse. The owner has chosen the public-internet launch, so this is mandatory.
- [x] Verify legacy cohostCode cannot expose credentials after upgrades; test owner/cohost isolation and credential revocation. Review globally readable team member/registration information and apply least privilege.
- [x] Rehearse schema dry-run/apply/idempotency, backup and restore on a disposable test database; resolve schema drift (existing field types are not reconciled), confirm version compatibility and document rollback.

### Public-internet security implementation order (required)

1. **Server boundary:** choose a trusted backend endpoint/hook architecture for join, reveal, and submissions. Keep superuser credentials off browsers; enforce rate limits and request sizes server-side.
2. **Session capabilities:** generate cryptographically random per-game access credentials and per-team session credentials; scope by game, team and role, rotate/revoke on kick or game end, and prevent tokens from appearing in public lists, expanded relations, URLs/logs, or realtime events. A join code locates a room, never authorizes team impersonation.
3. **Redacted board projection:** persist or generate an immutable game snapshot distinct from the author's question library. Public clients see only categories/values and the active permitted prompt, never unrevealed answers, future prompts, host-only scoring state or final answers. Private and public template selection must both work without opening the author library. Publicly published question packs remain inherently searchable; explain that limitation.
4. **Server-authoritative actions:** validate team identity, active question, round, mode, pause, lock/elimination, server deadlines, wager limits, one submission per intended action and game completion. Use transactional writes or equivalent race-safe uniqueness and idempotency.
5. **Safe data reads:** disable public enumeration of games, teams, registrations, and submissions; apply the same authorization to list, get, expansion and realtime subscriptions. Minimize personal information; make spectators read-only and revoke expired sessions.
6. **Acceptance gate:** CI must cover anonymous/no-token, wrong-game token, wrong-team token, revoked token, stale round, concurrent submissions, and attempts to read hidden answers via list/get/expand/realtime. Exercise host/TV/phone/co-host/spectator end to end on a throwaway database, including private boards and reconnect. Do not deploy while these are unresolved.

## P1 — essential polish and reliability

- [x] Accept lowercase game codes entered by phones (#29, merged); prevent URL path/query injection; test joining by entered code.
- [x] Fix JSON board media URL loss on round-trip; test export/import (#29, merged). Audit richer question types, uploaded media, and CSV format limitations; do not promise lossless export until supported.
- [x] Review concurrent host/cohost score updates, history creation, duplicate submissions and retry semantics; test conflicting updates and recovery from reconnect.
- [x] Verify phone/TV/host workflow across mobile viewport, Chromium and at least one Safari/Firefox browser (polish PR: WebKit/iPhone and Firefox CI job for the core flows; evidence is that job's CI run); smoke-test classic, special rounds, typed/MC/estimation, standalone/PWA, private boards, and reconnect.
- [x] Review PWA cache upgrade and offline behavior, accessibility (focus, contrast, keyboard, touch, screen-reader) and localization. SW cache bumped to lockout-v2 and limited to built assets (pwa.test.ts). axe WCAG 2.1 AA scan of every screen with 0 violations and keyboard-only join/buzz (e2e/accessibility.spec.ts). Localization: English only by product choice.
- [x] Review dependency vulnerabilities, registration abuse, password reset/email delivery, content rights for sample/media packs, and privacy/support information. Define monitoring and retention for games and submissions. `npm audit`: 0 vulnerabilities, CI gate added. Sign-up and reset-mail rate limits tested in security.spec.ts. Data, retention and SMTP: SECURITY.md (Data and privacy) and NOTES.md (Before a public launch). Retention period, SMTP and sample-pack content rights are owner decisions listed there.

## P2 — release gates (owner-authorized, not performed here)

- [x] Approve launch scope: public internet with strengthened privacy and anti-cheat (owner decision, 2026-12-23).
- [ ] Approve security model and verify all P0 public-internet requirements.
- [ ] Review and approve all PRs; require green CI and isolated staging acceptance.
- [ ] Verify production backup, migration dry-run, maintenance window, rollback and monitoring plan, and environment variables separately.
- [ ] Owner performs deployment and DNS decision only after explicit go-ahead; verify smoke test and rollback readiness.

## Security PR evidence (local run, 2026-12-23, disposable PocketBase 0.29.3)

- `npm run build`, `npm run lint`: pass. `npm test`: 101/101 pass. `npm run e2e`: 67 passed, 2 opt-in skipped, including `e2e/security.spec.ts` (20 direct-API abuse tests: no/wrong/revoked token, wrong game, wrong team, PIN brute force, stale round, duplicate and concurrent submissions, wager caps, hidden answers over list/get/expand/realtime, rate limits) and `e2e/upgrade.spec.ts` (v1 to current upgrade, refusal without hooks, legacy board snapshot, cohostCode migration, idempotent re-run, backup and restore rehearsal).
- Design and limits: SECURITY.md. Upgrade order and rollback: NOTES.md.

## Polish PR evidence (local run, 2026-12-23)

- `npm audit`: 0 vulnerabilities. Build and lint pass. `npm test`: 110/110. `npm run e2e`: 71 passed, 2 opt-in skipped (adds accessibility.spec.ts, sign-up/reset rate limits and the duplicate All In reveal test). CI cross-browser job (WebKit with iPhone 14 phones, Firefox): 56 passed, 0 flaky, https://github.com/danishali-codes/lockout/actions/runs/51323559955
- Reduced-motion support (reducedMotion.test.ts); the accessibility scans run with it on.
- Crash screen and not-found page (ErrorBoundary.test.tsx, accessibility.spec.ts).

## Earlier PRs (all merged into main on 2026-12-23)

- #28 — isolate E2E endpoints and safe sample config; CI passed (80 unit, 40 E2E passed; 2 opt-in specs skipped). https://github.com/danishali-codes/lockout/actions/runs/51298626485
- #29 — normalize join codes and preserve media URLs in JSON imports; CI passed (76 unit, 41 E2E passed; 2 opt-in specs skipped). https://github.com/danishali-codes/lockout/actions/runs/51298818038
- #30 — server-side paused/finished-game restrictions and self-registration setting; CI passed (68 unit, 42 E2E passed; 2 opt-in specs skipped). https://github.com/danishali-codes/lockout/actions/runs/51298872472. Team identity, locks, deadlines and secrecy are still open.
- #31 — additional co-host/registration ownership checks, including legacy host-less games. Stacked on #30; CI passed (68 unit, 44 E2E passed; 2 opt-in specs skipped). https://github.com/danishali-codes/lockout/actions/runs/51299471007
- #32 — registration requests restricted to the host/authorized co-host; direct API regression tests added. Stacked on #31; CI passed (68 unit, 45 E2E passed; 2 opt-in specs skipped). https://github.com/danishali-codes/lockout/actions/runs/51300082023. No production operations.

## Evidence and constraints

- Baseline main: https://github.com/danishali-codes/lockout/actions/runs/46614852711 (passed). Checklist PR initial run: https://github.com/danishali-codes/lockout/actions/runs/51298366128 (passed).
- Existing CI runs build, lint, Vitest and Playwright via scripts/test-pb.mjs on a throwaway PocketBase.
- NOTES.md documents known enumeration, private-template, final-answer and team-identity trade-offs; scripts/init-db.mjs confirms permissive guest rules.
