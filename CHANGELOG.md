# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.9.1] - 2026-12-26

- Change conversation card links so every `card_links[].url` is a per-card direct link `/?card=<en_name>&project=<project_id>` (identical to the retained `direct_url`), while `panel_url` / `viewer_url` remain the project panel entry; misspelled or unknown card names behave exactly as the existing `direct_url`.
- Update both skill documents to link each card name to its own `card_links[].url`, validate the initial `card` URL parameter in the card page with the same rules as the singleton `cardName()` check, and add regression tests.

## [1.9.0] - 2026-12-21

- Introduce the Schema v6 underlying tag system (`vault_tags` table and explicit `schema migrate` v5 -> v6 upgrade with read-only in-memory compatibility for legacy schemas) across physical binders (`entity_type='binder'`), owner decks (`entity_type='deck'`), and binder/pool entries (`entity_type='entry'`), supporting built-in single-value structured keys (`位置:`, `牌盒:`, `用途:` with in-place replacement) alongside open `key:value` and free tags (Unicode NFC + fullwidth colon `：` canonicalization, up to 20 tags per entity, and `audit` invariants `ORPHAN_TAG`, `FRIEND_DECK_TAG`, `INVALID_TAG`).
- Isolate tag revisions cleanly across views (`compute_state_revision` covers binder and entry tags without deck-tag cross-conflicts; `deck_pool_revision` and `compute_deck_edit_revision` track deck and stock tags), preserve entry tags across `split_entry`, isolate tagged unfiled pool entries from untagged `matching_entry` merges, enforce owner-only deck tags (`FRIEND_DECK_READONLY` + automatic tag cleanup when releasing an owner deck to a friend deck), and emit conditional zero-drift Markdown projections in `vault/我的牌册.md` and `vault/套牌/*.md`.
- Add tag display, search, and editing across `/binders` and `/decks`: binder header/directory/picker tags, quick structured fields in `#binder-modal` (`用途`, `存放位置`, `其他标签` preserving custom `用途:*`) and `#entry-modal` (`条目位置标签`, `条目标签`), entry tag badges across list/grid/pocket trays, deck pool `deck_tags` group badges, array-safe 409 conflict diffing, and a two-stage preview-then-commit `#deck-tags-modal` (`op: "update_tags"`) on editable owner decks.

## [1.8.4] - 2026-12-21

- Canonicalize reversible duplicate-face card names (such as `A // A` and `A // B // A`) across search, card details, conversation mentions, binder/deck edits, and deck import so alternate-art reversible printings do not hijack canonical cards while preserving distinct-face double-faced cards and existing database keys.
- Extract face-level `oracle_id` and mana value on `reversible_card` printings, require a valid matching `oracle_id` and language on Scryfall Chinese lookups, prefer non-flavor printings across foreground and background prefetching, and keep flavor-only fallback titles out of the search index.
- Self-heal previously poisoned cache entries lacking a valid `oracle_id` on startup, hot re-scan, read, and overwrite without inheriting stale or flavor-only aliases.

## [1.8.3] - 2026-12-20

- Place the single-card lightbox close button above the card artwork (right-aligned) instead of overlaying the top-right corner, keeping mana cost symbols unobstructed across upright and 90-degree rotated cards.

## [1.8.2] - 2026-12-17

- Restore the in-harness viewer on session restart. Keep the last project's panel available on its preferred port without granting tools access to that project.
- Reclaim the preferred port after a slow restart until a tool or HTTP request uses the fallback address.
- Compact empty asset groups in card details across card, deck and binder views.

## [1.8.1] - 2026-12-17

- Rotate horizontal MTG card faces clockwise by 90 degrees when enlarged in the lightbox across card, deck and binder views, covering split, fuse, room, planar and battle front faces while keeping upright backs, Aftermath split cards, regular cards and already-landscape images unrotated ([#72](https://github.com/magetechstudio-GH/mtPlugin-mtg-card-viewer-2612/pull/72)).
- Keep the enlarged image centered and contained without clipping or scroll overflow across wide, narrow and short viewports, with zero inline styles and full CSP compatibility.

## [1.8.0] - 2026-12-16

- Browse cards, decks and binders in the same indigo and gold theme. The in-harness viewer adapts to narrow windows and expands in place. Light mode remains available.
- Start a swap from a card in your deck. Search both sides by English or Chinese name, including partial names and near matches. Compare the cards, deck statistics and inventory changes before you confirm. This builds on [#70](https://github.com/magetechstudio-GH/mtPlugin-mtg-card-viewer-2612/pull/70).
- Magnify a pocket's cover or expand the full stack. Drag any card by its face to reorder it. The first card becomes the cover and lands on top when the stack folds back into its pocket.
- Replace or remove individual copies, including copies stored together. Removed cards return to unfiled stock. Undo draft changes or review them before saving.
- Choose 9 pockets, either orientation of 12 pockets, or a custom layout with up to 12 pockets per page. Existing larger layouts remain usable.
- Reuse existing records for double-faced cards when swapping by front-face name. Fix search timeouts, navigation after a swap and Game Changer counts in previews.

## [1.7.8] - 2026-12-15

- Use the deck and binder palette across the card, deck and binder views. Apply the selected theme before the first paint and keep text and background colors readable when the host injects light defaults during navigation or expansion.

## [1.7.7] - 2026-12-15

- Keep the agent plugin and its in-harness browser as the only supported entry. Retire the standalone launcher and external panel links. Card, deck and binder views expand in place, using full screen when the host permits it and the available panel space otherwise. See the [archive notes](docs/ARCHITECTURE.md#面板入口与封存范围) for the v1.7.6 snapshot.

## [1.7.6] - 2026-12-15

- Add multilingual MTG keyword hover and keyboard-focus tooltips (`core/public/keyword_tooltips.js`) to card rules text across `/`, `/decks`, and `/binders`, covering 207 official Comprehensive Rules (CR 701/702/207.2c) keywords in English, Simplified Chinese, and Traditional Chinese with mana/tap symbol rendering inside tooltip bodies, top-layer `popover="manual"` modal support, viewport clamping, layered `Escape` dismissal, clean rules text copy (`MTGManaSymbols.extractText`), full lifecycle cleanup, and graceful host fallback (#66).
- Preserve `zh_print_lang` across Scryfall `zhs`/`zht`, `mtgch.com`, and background Chinese prefetching (`core/scryfall_client.mjs`) so hover tooltip language matches each rendered face's language (with per-face mixed-language support and legacy-cache fallback).

## [1.7.5] - 2026-12-15

- Add single-transaction balanced paired deck swap (`换牌`) modal to the `/decks` toolbar (shared by both the WorkBuddy conversation viewer and standalone `manual_viewer.mjs`), enforcing equal outgoing and incoming totals, forbidding commander edits and cross-deck transfers, showing live binder/proxy/transit/precon-maybe stock hints (with double-faced front-face lookup fallback), and supporting frozen two-phase preview-then-commit with stale preview discarding and busy-state takeover protection (#64, #54).
- Extend `deck apply --payload-stdin [--dry-run]` (`deck_edits.py`) and `deck_payload.mjs` with `op: "swap"`: full-deck canonical name and double-faced multi-alias conflict detection (`AMBIGUOUS_CARD_ALIAS`, covering incoming, outgoing, and retained main/commander slots), server-verified `upsert_cards` and fail-closed catalog printing validation for `new`/`proxy_new` (preserving exact inventory collector numbers such as `0287`), batched `CATEGORY_REQUIRED` selection for missing categories, mixed-printing partial outgoing allocation (`printing_allocations` / `AMBIGUOUS_PRINTING`), multi-order transit rejection (`TRANSIT_MULTI_ORDER`), live `binder_entries` truth for same-transaction out-and-in transfers, and preservation of notes/categories/printings on repeatable slot quantity increases.

## [1.7.4] - 2026-12-15

- Add single-transaction, preview-then-commit deck slot editing (`调整槽位`) and explicit single-order transit arrival confirmation (`确认在途到货`) to the `/decks` card modal, shared by both the WorkBuddy conversation viewer and standalone `manual_viewer.mjs` with full write authentication, read-only enforcement, and graceful shutdown draining (#62, #54).
- Add `deck apply --payload-stdin [--dry-run]` (`deck_edits.py`) with a 12-table cross-inventory `deck_edit_revision` check computed post-rollup and post-validation, strict physical printing stock verification and mixed-printing conservation on whole-slot returns, mandatory business `reason` enforcement for genuine card removal, structured error `details` propagation, non-destructive business `409` handling in `viewer_connection.js`, and dual `deck_updated` + `binder_updated` SSE refresh that preserves unsaved `/binders` drafts while updating the deck pool.

## [1.7.3] - 2026-12-14

- Fix unresponsive cross-page navigation links (top-bar tabs, asset deck/binder links, and card modal links) in popup-blocking top-level WebViews such as the WorkBuddy preview pane while keeping three-tab coexistence in desktop browsers (#60, #54).
- Consolidate peer-link navigation into `viewer_singleton.js` (`wirePeerTarget` / `wireCardLink`) with explicit failure classification (`blocked` vs `cross_origin`), preventing native named-target navigation from overwriting cross-origin windows, opening a clean same-origin `_blank` fallback on cross-origin conflicts, guarding unsaved `/binders` drafts from automatic same-window replacement with an in-page notice, and keeping a native link fallback when `viewer_singleton.js` is absent.

## [1.7.2] - 2026-12-14

- Upgrade the optional foreground standalone server (`server/manual_viewer.mjs`) from a read-only card lookup view to the full three-page panel (`/`, `/decks`, and `/binders` with full binder draft/preview/write support), sharing the same codebase and write safeguards with the WorkBuddy conversation viewer (#57, #54, #52).
- Enforce an explicit method+path allowlist on the standalone server (blocking conversation-mention routes and keeping CORS disabled), add `--read-only` (rejecting binder writes including dry-run with `403 READ_ONLY_MODE` and disabling write/preview controls in the UI) and `--allow-translate` (disabled by default), isolate POSIX Python write subprocesses in their own process group so terminal `Ctrl+C` drains active writes cleanly before exiting (`130`/`143`), record standalone edits under `manual-binders-ui`, and allow standalone card search to fall back to the catalog and cache when the local vault cannot be read.

## [1.7.1] - 2026-12-14

- Add a one-click text decklist export preview dialog (`导出牌表`) to the `/decks` toolbar (#55). Opens a snapshot of the full deck regardless of active page filters, formats cards with recorded printing allocations as `qty Card Name (SET) collector_number` (merging identical printings, capping over-allocations, and falling back to plain names for unallocated or unowned/untracked slots) with commanders after a blank line, and provides one-click copy (with in-modal selection fallback) and `.txt` file download.

## [1.7.0] - 2026-12-14

- Add an optional foreground viewer for issue #52. Run `node plugins/mtg-card-viewer/server/manual_viewer.mjs --repo-dir "<absolute project path>"` from the marketplace root. The read-only card page stays available when WorkBuddy or its MCP process exits. Bookmark the printed URL and use Ctrl+C to stop.
- Keep the manual viewer on a separate fixed loopback port. It shares card lookup code with the conversation viewer but has no binder writes, conversation sync or paid translation calls.

## [1.6.3] - 2026-12-13

- Unify session mentions and focus state (card, deck, binder) into one incremental-merge session file so concurrent viewer processes in the same conversation no longer overwrite each other's mentions; emit an initial SSE `snapshot` plus `mentions_changed` events across `/`, `/decks`, and `/binders` via shared `viewer_connection.js` so disconnects never lose focus updates and healthy SSE stops unnecessary polling (#45).
- Move single-active-tab arbitration per viewer kind to the local HTTP server (`/api/events` + `POST /api/viewer-page`), protecting unsaved binder drafts from being displaced by newly opened tabs, requiring explicit click-to-reclaim for dormant tabs, and focusing ready same-origin peer tabs directly (#47).
- Extract shared `card_detail.js` so card artwork, flip state, rules text, rulings, and vault assets stay consistent across the single-card page, deck modal, and binder modal (#48).
- Harden engine write commands to validate inside a single database open (using a private read-only copy whenever uncheckpointed `-wal` or `-journal` files exist) so legacy and schema-colliding databases are never modified by rejected writes (#50).
- Improve deck import and swap usability: resolve Universes Beyond / flavor-name printings via `(set, collector_number)` batch lookup and `/cards/named?exact=` with strict `flavor_name` verification and per-row mismatch skipping, normalize spaced single-slash multi-face names (`A / B` → `A // B`) while preserving exact DB name precedence, batch-report all missing metadata cards before write, and enrich `deck swap` count-mismatch errors with totals, duplicates, multi-copy entries, and read-only slot diagnostics (#43, #49).
- Improve MCP server shutdown, port handoff, and reconnect reliability: cleanly close stdio readline and pending timers on `SIGTERM`/`SIGINT`, wait for accepted binder writes and `VaultClient.writeQueue` to drain before force-closing connections or exiting (rejecting post-close writes with `503 SERVER_CLOSING`), retry `preferredPort` on `EADDRINUSE` with a cancellable 700 ms backoff window, warm-bind on `notifications/roots/list_changed` with sanitized `no_workspace` detail enums, and add actionable wake-up guidance to `#server-offline` banners across all three pages (#44, #49).

## [1.6.2] - 2026-12-12

- Render mana costs, color identities, rules text symbols, and rulings symbols as cached SVG icons across `/`, `/decks`, and `/binders` via an on-demand local `/api/symbol` proxy backed by `CacheStore` (`symbology.json` + SHA-1 `symbols/` cache, strict structural static-SVG allowlist validation, 12 s timeout mapping to `504 SYMBOL_TIMEOUT`, independent symbol concurrency pool with shared Scryfall `HTTP 429` cooldown, zero bundled official SVGs), isolate card artwork with `img.card-art`, preserve `{...}` tokens when copying rules text, and fall back gracefully to literal text on unknown symbols or load failures (#6).
- Default framed views (`!loopback && !isTopLevel()`) to in-place `_self` navigation across `wirePeerLink`, `deckLink`, and `syncSingleLink` even when hosts do not inject `host.inPlaceNav`, while preserving loopback wide-screen links, top-level singleton tab coexistence, and missing-controller fallback (#26, #35).
- Trim leading/trailing whitespace before Chinese stock lookup caching and reload cleared dictionaries once vault initialization recovers (#42).

## [1.6.1] - 2026-12-12

- Load card names and deck summaries in one read. Reuse stock results and deck lists while the local vault is unchanged, and refresh them when the database, its journals or project configuration changes (#40).
- Keep learned Chinese aliases searchable while refreshing expired English card data, including when more than one card shares an alias (#39).

## [1.6.0] - 2026-12-12

- Add a live, read-only **套牌池 (`decks`)** scope to `/binders`, `binder show --decks`, `mtg_open_binder_viewer`, and the viewer singleton protocol, and include it in **全部馆藏 (`all`)**: shows owner-deck `genuine`, `proxy`, and `in_transit` cards with printing expansion (capping over-allocated printings to slot quantity), deterministic `de_*` IDs, clickable deck links, commander/status badges, multi-select deck-status chips (`正版` / `代牌` / `在途`), deck name/ID/status search, deterministic `all` group ordering (`physical binders → 未入册牌仓 → 套牌池`), auto-exit from binder simulation when focusing `decks`, Schema v4 read-only browsing, and an independent `deck_pool_revision` that refreshes deck entries without colliding with binder drafts (#36).
- Share public card metadata and the 500 MiB card image cache across projects under the same cache directory (keeping per-project sessions isolated), store Chinese aliases alongside card records, deduplicate images by full source URL, and read printing artwork and resolved language atomically from the same printing record to prevent concurrent alias overwrites or mislabeled artwork languages (#38).
- Remove the 10 s HTTP-layer refresh cooldown (relying on Scryfall/mtgch tiered rate limits), unify cached Chinese lookup state into `zh: { status, source, checkedAt, retryAt }` and printing lookup state with backward-compatible migration on read, and track per-card in-flight refreshes across `/`, `/decks`, and `/binders` so refresh buttons reliably disable while running and always recover on completion or error (#37).

## [1.5.4] - 2026-12-12

- Replace single-select deck status buttons and `#physical` dropdown with multi-select presence-status chips (`正版` / `代牌` / `在途` / `在牌册中` / `未持有`) displaying live per-status card counts, combining cleanly with `仅 GC`, category, color identity, mana curve, and search filters, and auto-hiding on friend decks (#34).
- Add host-neutral `host.inPlaceNav` support (`wirePeerLink` `inPlace` option plus internal links on `/`, `/decks`, and `/binders`) so embedded sidecars switch views in-place via `_self` while keeping **大屏打开 ↗** (now on all three pages including single-card view) for opening the loopback browser and preserving independent three-tab coexistence in browsers (#34).

## [1.5.3] - 2026-12-11

- Display unallocated deck cards that already exist in your binders as **在牌册中** instead of **未持有** on `/decks`, showing binder name and page/pocket location (or unfiled pool), aggregating same-slot copies, separating `in_binder_count` from `unowned_count` in overview stats, adding the **仅在牌册中** quick filter, status dropdown/grouping, binder-name search, modal asset badge alignment, and live/deferred `binder_updated` refresh (#31).
- Harden local HTTP server reliability: prevent `ERR_HTTP_HEADERS_SENT` process exits when `/api/events` subscription registration throws (cleaning up partial unsubscribes and `server.streams`), and map `/api/image` 12 s timeouts to `504` (`IMAGE_TIMEOUT`) while cleanly distinguishing client disconnects from upstream `500` errors (#23, #30).
- Support leading-zero collector-number fallback (e.g. `0287` → `287`) across Scryfall, `mtgch.com`, `enrichBatch`, and binder edit dropdowns with automatic legacy `not_found` cache upgrade (`cnFallbackVersion`), hide failed printing-art buttons after 404 fallback, and auto-retry printing art on manual refresh.
- Add single-transaction `printing set --batch-json` (preserving multi-printing same-card batches under `--replace`) and optional `deck import --import-printings` with inherited-copy deduction and recorded language/nonfoil matching (#19, #20, #21).

## [1.5.2] - 2026-12-11

- Unify Chinese card names across the single-card viewer, deck viewer, binder viewer, conversation mentions, search, and tactical guide: prefer cached Scryfall/mtgch.com Chinese names and fall back to vault names with trailing `*` stripped while keeping old vault names searchable and matchable; show full names for shared-art multi-face cards and per-face titles for separate-image DFCs.
- Add rate-limit-safe background Chinese prefetching (`unique=cards` batched `oracleid` lookups for Simplified Chinese plus foreground-yielding fallback for empty-shell/non-`zhs` cards), binder-scope priority ordering, incremental binder metadata refresh that preserves unsaved drafts and modal flows, and single-file unreadable cache isolation (`EACCES`) on both startup and read paths.
- Unify top-bar navigation on `/`, `/decks`, and `/binders` into fixed-position segmented tabs (`单卡` / `套牌` / `牌册`) with `aria-current="page"` and zero layout shift when switching views.
- Include upstream direct read-only vault queries (avoiding full DB copy on routine reads), new snapshot command support, and Node 20 test timeout fixes (#22).

## [1.5.1] - 2026-12-11

- Enforce Scryfall tiered rate limits (`500 ms` on search/named/random/collection, `100 ms` on standard API endpoints) and shared `HTTP 429` cooldowns across Node and Python, decouple `cards.scryfall.io` image downloads into a bounded concurrency pool, block cross-origin HTTP redirects in Python Scryfall fetches, and batch `deck import --fetch-scryfall` Chinese lookups by `oracle_id` (#11).
- Decouple MCP session initialization from HTTP server binding with lightweight `notifications/initialized` warm bind, in-process HTTP self-recovery that preserves write tokens and Scryfall cooldowns, `0600` rotating sanitized lifecycle logs, explicit `port_fallback` reporting, and cross-project-safe disconnect recovery with `VIEWER_TOKEN_INVALID` reload guidance across `/`, `/decks`, and `/binders` (#18).
- Include upstream empty-shell Chinese cache self-healing, deck-ownership lookup fixes, interrupted first-init recovery (#16), and Python 3.10 engine test compatibility in the marketplace package.

## [1.5.0] - 2026-12-11

- Manage physical binders in list, image grid, and paged pocket views. Preview and save a session draft across binders, with per-change conflict resolution.
- Upgrade project vaults to Schema v5, preserving existing stock and printing allocations in the unfiled pool.
- Open a dedicated binder viewer alongside card and deck viewers with `mtg_list_binders` and `mtg_open_binder_viewer`.

## [1.4.1] - 2026-12-10

- Keep one active card viewer and one active deck viewer per project and origin. A new tab takes over its page type and suspends the previous viewer.
- Open decks from card assets and open a card directly from the deck preview. Reuse the corresponding browser tab when available.

## [1.4.0] - 2026-12-10

- Link deck assets and bound orders to their deck, preserve the current project and collapse owner decks by default.
- Use mtgch.com Chinese rules and artwork when Scryfall has no Simplified Chinese printing. Retry temporary failures after ten minutes.
- Validate JPEG, PNG and WebP images before caching and serving them, and invalidate cached images when their printing changes.

## [1.3.0] - 2026-12-10

- Owner decks can now include planned, unowned slots with notes. The deck viewer counts and filters them. Inventory searches exclude them by default. Use `inventory search --include-unowned` to include plans.
- Schema v4 records the set, collector number, language, finish and quantity of individual copies in deck slots, binder stock, idle proxies and unbound orders.
- Use `doctor` for read-only diagnostics. Preview older vault migrations with `schema migrate --dry-run` and apply with `schema migrate --apply`. The status tool reports the on-disk version.
- The deck wall, list previews and single-card views display the recorded printing. Asset details show each allocation and how many copies still have an unspecified version. Missing printing images fall back to the default card art.

## [1.2.0] - 2026-12-10

### Added
- **Independent Moxfield-Style Deck Viewer (`/decks`)**: Added a dedicated multi-card deck browser supporting both Visual Card Wall and compact Text List views, grouping by category / mana value / physical status / flat, mana curve histogram, quick filters (Game Changer, proxy, in-transit, category, color identity, search), and an embedded same-window single-card preview modal with full card imagery, official Chinese or English Oracle text, official rulings, and vault inventory details.
- **Five-Section Tactical Guide Module (`core/tactics_guide.mjs`)**: Replaced raw deck notes with a structured 5-tab tactical guide panel (`1. 核心思路`, `2. 起手调度`, `3. 导师策略`, `4. 针对策略`, `5. 组合技列表`) with server-side card-name tokenization. Both in-deck cards and external hate/counterplay cards render as clickable links that open the same-window single-card modal without resetting the active tab or scroll position during background metadata enrichment.
- **Immutable Deck IDs (`dk_<8hex>`), `deck meta`, and `deck copy`**: Indexed decks by a single immutable `deck_id` so renaming a deck, changing its author, or toggling ownership preserves all deck viewer links; added `deck copy` to clone a deck under a fresh unique `deck_id`.
- **MCP Deck Listing & Direct Links**: Added `mtg_list_decks` and `deck_url` generation so assistants can link recorded deck names directly to `/decks?deck=<deck_id>`.
- **Host-Neutral Extension Points**: Added neutral `window.__MTG_HOST__` integration hooks, optional wide-screen loopback viewer links (`open-wide` / `copy-wide` with manual-copy fallback), and pluggable `vaultClientFactory` / `tacticsDir` options in `createApi`.

### Changed
- **Hardened Schema v3 Lineage & Path Guards**: Expanded `assert_schema_lineage` to validate per-table v3 column sets before restore/write operations, and strengthened protected-path matching against case-insensitive filesystem aliases.
- **Non-Blocking Deck Metadata Prefetching**: Added incremental Scryfall metadata caching and background prefetching so `/api/deck` renders immediately and updates card thumbnails and Chinese names in place.

## [1.1.1] - 2026-12-09

### Fixed
- **Data Safety (`SCHEMA_COLLISION` guard)**: Added a table-schema fingerprint check (`assert_schema_lineage`) for `schema_version="3"` databases across `read_connection`, `validate_database`, `ensure_schema`, and `rollback` snapshot restoration. Any database claiming `schema_version="3"` whose tables (excluding `sqlite_*` internal tables) or `decks` column structure do not match upstream v3 — including local fork v3 databases and hybrid databases — now fails closed on both reads and writes with `SCHEMA_COLLISION` before touching disk bytes, switching `journal_mode`, or creating backups.
- **MCP & Panel Error Exposure**: Preserved structured `error_code` (`vault_error_code` / `vault.error_code`) in `VaultClient`, `mtg_vault_status`, `mtg_lookup_card`, `mtg_vault_search`, and `/api/stock` so colliding or unsupported vaults are surfaced explicitly instead of appearing healthy or merely unowned.

## [1.1.0] - 2026-12-09

### Added
- Standalone open-source repository structured as a WorkBuddy Agent Plugins 1.0.0 marketplace (`magetechstudio-mtg-plugins`) containing the `mtg-card-viewer` plugin.
- Deterministic marketplace archive packaging (`dist/mtg-card-viewer-marketplace-v1.1.0.zip`) with Unix permission preservation, SHA-256 checksums, GitHub Releases distribution, and GitHub Pages hosting.
- Local and CI dual-layer sanitization & schema validation gate (`scripts/validate.mjs`), including self-scan verification and version consistency checks across manifests, runtime code, and docs.
- Enhanced Python discovery (`detectPython`) supporting `MTG_PYTHON` and WorkBuddy bundled Python installations (`versions/current`), plus `MTG_VAULT_PROTECTED_PATHS` user-configurable path protection.
- Explicit `MTG_TRANSLATE_DISABLED` opt-out switch and strict `https://` / loopback hostname enforcement for translation API endpoints.

### Changed
- **Breaking (Schema v3)**: Renamed the `decks` table column for deck note files to `note_filename`, bumped `SCHEMA_VERSION` to `"3"` and `ENGINE_VERSION` to `3`, and added safe automatic migration for v1/v2 vaults (including cross-version rollback mapping and read-only in-memory upgrades). If you commit `.mtg-vault/vault.sqlite3` to Git across multiple machines, upgrade all machines to `1.1.0+` together.
- Renamed the vault management skill to `mtg-project-vault` to avoid name collisions with external vault skills.
- Simplified `scripts/install_local.mjs` to register only the `magetechstudio-mtg-plugins` marketplace without writing duplicate global MCP or skill entries.
- Switched vault update timestamps from a hardcoded timezone offset to the host system's local timezone.
- Preserved Markdown link labels when pasting single-tab panel links without a `card=` query parameter in `card_matcher.mjs`.

### Removed
- Removed legacy external vault migration commands and historical bootstrap importers; disaster recovery across machines is handled via Git-tracked `.mtg-vault/vault.sqlite3`, while local undo uses `.mtg-vault/backups/` and `rollback`.
- Removed card-face Oracle text AI translation; card faces display official Chinese prints when available and English Oracle text otherwise (optional AI translation remains available for official Scryfall rulings).
