# tock-mcp

Read-only MCP server for Tock (exploretock.com): metro directory, per-metro
restaurant search, venue detail, a venue's bookable calendar, and the signed-in
user's reservations. Eight `tock_*` tools, stdio, no required env config (`TOCK_WS_PORT` optionally overrides the fetchproxy concentrator port — see below).

**Archetype: Pattern A** (every call rides the fetchproxy bridge — see
`docs/fleet-conventions.md` in `chrischall/workflows` for what A vs B means).
Pattern A is forced here, not chosen: `www.exploretock.com` answers *every*
server-side path — `/`, `/city`, `/{slug}` — with `403` + `cf-mitigated:
challenge` + a "Just a moment…" interstitial. There is no login form to POST, no
consumer token exchange, and nothing to lift out of the browser and replay from
Node. The same-origin `fetch(path, {credentials:'include'})` inside the user's
tab returns the full SSR HTML with no challenge. That in-tab fetch *is* the
transport.

`src/transport-fetchproxy.ts` declares `domains: ['exploretock.com']` (one
domain; subdomains match the declared root) with `defaultSubdomain: 'www'`, so
every request goes to `www`. The port is left unset, so `@fetchproxy/server`
binds `FETCHPROXY_WS_PORT ?? 37149`, the shared fleet concentrator.
`TOCK_WS_PORT` overrides it for local testing only; never pass `37149`
explicitly, because an explicit port outranks the fleet-wide
`FETCHPROXY_WS_PORT` override.

## Build & test

```bash
npm run build   # tsc → dist/*.js + mcp-utils-bundle → dist/bundle.js (the bin entry)
npm test        # typecheck (src + tests, tsconfig.test.json) + vitest, no bridge needed
```

`tsconfig.json` / `tsconfig.test.json` extend the `@chrischall/mcp-utils`
presets, `vitest.config.ts` is `defineFleetConfig` (which already excludes
`.claude/**` agent worktrees), and `bundle` is `mcp-utils-bundle`.

`tests/helpers.ts` exports `stubClient({ slices, html, graphql, errors })` — a
hand-rolled `TockClient` stub keyed by `"path::sliceKey"`. Tool tests drive that;
they never touch a transport. `tests/server-boot.test.ts` (the mcp-utils
`defineServerBootSuite`) spawns the real `dist/bundle.js` with no
`node_modules` and asserts the `tools/list` handshake; it builds on demand.
`tests/contract.test.ts` reads the built bundle's `tools/list` and runs the
`/test` kit's annotation, `_meta.mint`, manifest-roster, packaging and
release-file checks; its intent table is the one decision kept here.

## The SSR store is a JS object literal, not JSON

Every consumer page embeds `window.$REDUX_STATE = {…}`. Two things make it
illegal JSON:

- absent values are the bare identifier `undefined` (e.g. `"jwtToken":undefined`)
- the `navigation` slice embeds inline `function` values

So **never parse the whole store.** `extractReduxSlice(html, key)` (in
`src/redux-state.ts`) is a thin wrapper over `@chrischall/mcp-utils/scrape`'s
`extractJsonKeyAfterMarker(…, { sanitize: true })`: it reads one named
top-level slice, skipping sibling values as arbitrary JS, and rewrites bare
`undefined` → `null` before `JSON.parse`. Slicing by key is what sidesteps
`navigation`'s functions. The wrapper's job is Tock's contract — the marker
list and a `ParseError` naming what failed.

The slices in use: `app` (metro directory on `/city`; the business record on
`/{slug}`), `consumerPage` (listings on `/city/{metro}`), `calendar` (offerings
on `/{slug}`).

Business listings are buried in a CMS/widget tree
(`…variant.N.template.widget.M.content.business`). `src/parse.ts` therefore
**walks for the shape, never the path** — `collectArrays` finds arrays whose
items have `domainName` + `name`; metros are arrays whose items have `slug` +
`name` + numeric `businessCount` (largest match wins, deduped by slug). Keep new
parsers in that style; a hard-coded path breaks on the next CMS reshuffle.

## Response-shape quirks worth knowing before you design a tool

- **Availability is a union, not a per-date answer.** `calendar.offerings`
  carries `openDate[]` and `openTime[]` as unions across *all* experiences. The
  Tock UI filters client-side; there is no per-date availability API to call.
  `/{slug}/search?date=…` returns the same store re-centered, and the
  `availability` slice stays `isInitialized:false`. So `tock_get_availability`
  can honestly report `dateOpen` (is the date in `openDate[]`) but **cannot**
  say which times exist on that date. Don't add a tool that implies it can.
- **`/profile` SSR is a decoy.** It does embed a `$REDUX_STATE`, but `patron`
  has `purchaseHistory: null` / `purchaseSummaries: []` even when signed in —
  the data is lazy-loaded post-hydration. Parsing the store for reservations
  returns empty, not an error.
- **Authenticated reads go through GraphQL with the op name in the path:**
  `POST /api/graphql/<Op>?opname=<Op>`, JSON body, clean JSON back. Only
  `PatronReservationHistory` is pinned (`src/graphql-ops.ts`, query text verbatim
  from the web app). Live-verified 2026-07-05; CI mocks the client, so re-verify
  against a real 200 before treating it as still true.
- **`PatronReservationHistory` has no date filter** — only `offset`, `limit` and
  `selection`. A `start` / `end` range on `tock_list_reservations` therefore
  pages each list (`fetchRange`) and filters locally. Don't add a date variable
  to the query: its text is pinned to what the web app sends.
- **`tock_verify_reservation` is the incident fix, and its shape is deliberate.**
  #48: a booking was reported "confirmed" on one screenshot and never existed.
  #49 wrote the rule into the skills — but prose only helps if the agent
  remembers it, so the rule is now executable. Three things it must keep doing:
  read UPCOMING **and** CANCELED **and** PAST (a voided booking only shows in
  CANCELED, a past-dated one only in PAST — checking `upcoming` alone
  misreports two of three cases); prefer a live record over a cancelled one for
  the same venue/date (a rebook leaves both); and treat an absence seen inside
  `LAG_WINDOW_MINUTES` as inconclusive, because `PatronReservationHistory` lags
  the Reservations tab by minutes. A `not_found` is `"attempted, unverified"` —
  never "failed to book", never a pass. Venue matching is guarded too
  (fleet-audit#769): an exact folded name/slug match wins, a substring needs
  `MIN_SUBSTRING_MATCH` (4) characters, two venues hit on one date return a
  fourth verdict `ambiguous`, and a shorter query that only partially matches
  returns `not_found` flagged `venueQueryTooShort` + `nearMatches` with
  `recheckAdvised: true` — an absence caused by the query is not evidence.
  **Live-verified 2026-08-10** through the bridge against the signed-in account:
  a real past booking (Spaghett 2025-11-13) returns `confirmed` by both name and
  slug; the incident booking (Soul Gastrolounge 2026-07-31) returns `not_found`
  with `recheckAdvised: false` at 15000 minutes — independently reproducing the
  #48 finding from live data; the same query at 1 minute returns
  `recheckAdvised: true`. Note an omitted `bookedMinutesAgo` always advises a
  re-check, even for a years-old date. That is deliberate: the lag depends on
  when the RECORD was created, which the response never reveals, so
  inconclusive is the only honest default — never report an absence you cannot
  date.
- **Tock has no profile query.** `tock_get_profile` derives identity from
  `ownerPatron` on a purchase, so a signed-in account with zero reservations
  yields a deliberate `McpToolError` rather than a fabricated profile. That is
  the designed outcome, not a bug to route around. It never reads
  `dinerPatron` (can be a guest) and skips any purchase with
  `firstTransferredTo` set (the owner can be the other party), so it scans a
  page of purchases rather than the first one.
- **`/api/consumer/*` is protobuf**, not JSON — a JSON body gets `415`. It only
  drives autocomplete. The SSR store already has everything, so we don't call it.

## Writes are deliberately not shippable — don't "finish" them

`docs/TOCK-API.md` documents the full reverse-engineered booking protocol
(lock → price → confirm, protobuf over `/api/ticket/*`), and `src/protobuf.ts`
is a working wire codec that encodes the lock message to the exact 30 bytes seen
live. It ships **unused, on purpose.**

Every `/api/ticket/*` request authenticates with app-injected `X-Tock-*` headers
— `x-tock-authorization` (session auth secret), `x-tock-session`, and
`x-tock-fingerprint` (anti-bot device fingerprint) — set by the app's in-page JS
interceptor. A fetchproxy in-tab fetch carries the browser's **cookies only**,
not those headers; a byte-identical cookie-only replay of the lock returns
`{1002, "Unknown business identifier", 404}`. Completing booking would require
either reading and forwarding the user's live session tokens (credential
harvesting) or reconstructing the fingerprint (bot-detection bypass). Both are
out of bounds. Everything *else* is solved — the codec, the offering-type gate,
the guest block from `GET /api/patron/profile` (plain JSON) — which is exactly
why this boundary needs restating rather than rediscovering.

Two related traps recorded from the live capture, in case a future probe
revisits this: a confirm replayed with a **stale cart id** is a silent no-op
that still renders the post-booking modal (the modal is not proof of a booking),
and the GraphQL `purchases` query lags the Reservations tab by minutes, so a
single immediate re-read proves nothing.

**UNVERIFIED:** step 4 (cancel) was never cleanly captured — the request tears
down on the post-cancel navigation, so its endpoint and bytes in
`docs/TOCK-API.md` are inferred. Field `22` of the guest block is unmapped.

## Both skills publish, and this repo's directory name is why that is safe

This repo ships **two** skills — `skills/tock-mcp/SKILL.md` (MCP usage) and
`skills/tock-fpx/SKILL.md` (fpx/CLI tier) — and there is no root `SKILL.md`.
`release-please.yml` passes **no** `skill-path`, so both are packaged and
published, each under its own directory name. The resolution rules are
fleet-wide; `chrischall/workflows`' `docs/fleet-conventions.md` is their
canonical statement and they are not restated here.

What IS specific to this repo: the primary skill's directory is
`skills/tock-mcp/`, which is also the repo name — so the directory-name slug it
publishes under is the same `tock-mcp` slug the old `skill-path` pin produced.
Unpinning added `tock-fpx` beside it without moving or orphaning anything. The
fleet's other multi-skill repos were not so lucky (`ofw-mcp` -> `ofw`, and so
on). **Renaming this directory would move the slug** and strand the existing
ClawHub listing; don't.

Historical, and still the reason to check that a release actually shipped a
`.skill`: at v0.2.0 the action only looked for a root `SKILL.md`, printed
"SKILL.md not present — skipping skill packaging", and cut a release with **no
`.skill` asset and no ClawHub publish** — silently, with the tag and GitHub
Release looking clean.

## Versioning

See `chrischall/workflows` `docs/fleet-conventions.md`: [The files that carry the version](https://github.com/chrischall/workflows/blob/main/docs/fleet-conventions.md#the-files-that-carry-the-version), [Don't hand-bump versions or tags](https://github.com/chrischall/workflows/blob/main/docs/fleet-conventions.md#dont-hand-bump-versions-or-tags) and [`server.json` description: 100 characters max](https://github.com/chrischall/workflows/blob/main/docs/fleet-conventions.md#serverjson-description-100-characters-max). This repo's only plain version file is `src/version.ts`.

<!-- pr-workflow:v3 -->
## Pull requests & release notes

Fleet policy — Conventional-Commit PR titles, labels, the auto-review /
auto-merge ladder, auto-review follow-up issues, PR timing, and release PRs —
lives in `~/.claude/CLAUDE.md`. Don't restate it here; the copies drifted.

Shared technical conventions (publishing, bundling, versioning guards,
write-verification, transport archetypes, testing traps) live in
[`chrischall/workflows`](https://github.com/chrischall/workflows):
`docs/fleet-conventions.md`, plus `README.md` for the CI pipeline contract.

Repo-specific: `ci.yml` runs the gate in **status mode** — an un-armed PR is
blocked by a yellow `ci-gated` commit status rather than a red job, and the
repo ruleset requires the `ci-gated` context (not `ci / ci`). A PR that looks
"pending forever" is un-armed, not broken.
