# `odoo status`

A local page tracking subscribed community/enterprise pull requests: their checks, mergebot
state, messages and details, on a two-column board ("My pull requests", "Review").

```sh
odoo status            # starts the server on 127.0.0.1:8079 and opens the page
odoo status -p 8090    # other port
odoo status -o         # don't open the browser
```

Running it again while a server is up only opens the page (`GET /api/ping`). `Ctrl+C` stops
the server.

## Architecture

```
browser (status_data/*.js)  ──HTTP/JSON──▶  Bun server (src/commands/status_command.ts)
                                              ├─ src/status/store.ts   subscriptions.json
                                              ├─ src/status/github.ts  `gh` CLI
                                              └─ src/status/runbot.ts  Runbot API, mergebot page
```

- **Server**: `Bun.serve` on `127.0.0.1` only, serving a whitelist of static files
  (`STATIC_FILES`) and a small JSON API (`getRoutes`: one line per route).
- **Page**: plain ES modules, no framework and no build step, matching the rest of odoo-cli
  (`memory_data/` works the same way). The DOM is built with `h()` (`utils.js`), which only
  uses `createElement`/`setAttribute`/`append`: text from GitHub is never parsed as HTML,
  except through `renderHtml` (see below). Clicks are delegated: an element with
  `data-action="x"` calls `ACTIONS.x` (`main.js`), `data-details-action` the panel's ones
  (`details.js`).
  - `main.js`: board, cards, add dialog, refresh loop.
  - `details.js`: detail panel (overview, conversation, commits, files). It talks back to
    `main.js` through document events (`details:change`, `details:conversation-opened`)
    rather than imports, to avoid circular imports.
  - `cache.js`: IndexedDB key/value cache.
  - `utils.js`: `api`, `h`, `renderHtml`, `safeUrl`, date formatting.

## Data

### Entries

An entry (a card) is a **forward-port chain**: a list of versions, one per target branch from
the one the chain started from, each being a branch name with its PRs in `odoo/odoo` and/or
`odoo/enterprise` (`REPOSITORIES`). Adding a PR URL resolves its branch, then the latest PR of
that branch, whose mergebot page lists the whole chain (see "Forward ports"). A PR targeting
master has a single version, shown as before chains existed: its statuses on the card itself.
Otherwise each version is a row with its own statuses (status dot, merged checks of its PRs,
Runbot bundle), followed by the targets it isn't forward-ported to yet. Clicking a row opens
its PRs in the detail panel.

Entries live in `subscriptions.json` (gitignored), the **single source of truth**: rewritten
whole on every change, writes serialized (`Store.save`). It stays on the server, rather than in
the browser, because:

- browser storage is per origin, and the port is part of it: another `--port`, browser or
  profile would show an empty list;
- adding/refreshing/forward-port logic runs on the server, which would otherwise have to be
  sent the list on each call;
- a JSON file can be read, backed up and fixed by hand.

Closed/merged entries (all PRs closed or merged) are greyed out in their column until removed
(no confirmation needed for those). They are frozen (`done`: never fetched again) once their
chain can't go further: its last PR targets master, or was closed rather than merged. A chain
merged before reaching master (e.g. `fw=` limit) is never frozen, as the mergebot doesn't tell:
refreshing it only costs a mergebot page.

Entries saved before chains existed are migrated on load (a single version), and refreshed
once even if closed. An entry whose chain holds PRs of other entries (e.g. forward ports
added on their own) absorbs them on refresh (`removed` in the refresh response).

### Detail panel cache

The panel's data (description, conversation, commits, files) is fetched on demand
(`GET /api/pull-requests/:owner/:name/:number`) and cached in IndexedDB (`cache.js`), together
with the PR's GitHub `updatedAt`. Cached details are shown immediately; they are fetched again
only when `updatedAt` moved (any comment, push, label...) or on "⟳". Being a cache, any
IndexedDB failure is a miss, and nothing is pruned (clearing the site data resets it).

## Data sources

Each piece of information comes from the most authoritative source available:

| Information | Source | Why |
|---|---|---|
| PR state, title, messages, dates, details | `gh` CLI (`gh pr view`, `gh api graphql`) | Reuses the user's GitHub auth; no token handling in odoo-cli. |
| Checks | Runbot `GET /runbot/api/commit/<head sha>`, GitHub's `statusCheckRollup` as fallback | Runbot has statuses before they are sent to GitHub, with descriptions. |
| Branch CI summary ("runbot" pill) | Runbot `GET /runbot/api/bundle/<branch>` | State of the last batch across all builds of the bundle. |
| Approval ("r+"), staged, error | Mergebot PR page (`mergebot.odoo.com/<repo>/pull/<n>`) | The mergebot is the only one knowing; parsing `@robodoo r+` comments is wrong (ignores `r-` by others, rights, resets...). |
| Forward-port chain, merged vs closed | Batch table of the mergebot PR page | Lists every PR of the chain per target and repository, from any PR of it, including future targets; GitHub shows merged Odoo PRs as closed. |
| Markdown | GitHub's `bodyHTML` | Renders exactly as on GitHub (mentions, `#123` links...). |

Runbot's API is documented in the runbot repository (`runbot/documentation/api.md`). The
mergebot has no API: its PR page follows a fixed template (`runbot_merge/views/templates.xml`)
whose first info block reads `Blocked`/`Ready`/`Staged`/`Merged`/`Closed`/`Error`, and whose
"Review" item has class `ok`/`fail` while blocked. If that template changes, parsing silently
degrades to "unknown" (shown as open), it never breaks a refresh.

**Forward ports**: below that block, the mergebot PR page has a batch table
(`dashboard-table` template): one row per target branch, oldest first, one column per
repository, each cell holding the PRs of that target and repository with their state as
tooltip ("merged at ...", "opened, ..."). Any PR of a chain gives the whole chain, so a refresh
reads the page of the latest open PR only (`getSeed`), fetching through `gh` only the PRs
still open or new. Rows without PRs are targets not forward-ported to yet. If the page can't
be fetched or has no table, the known versions are refreshed as they are, and open versions
look for a missing counterpart by branch name (`gh pr list --head`).

## Rendering GitHub HTML

`renderHtml` inserts GitHub's `bodyHTML` with `Element.setHTML` (Chrome ≥ 146), the only place
where the page parses HTML. GitHub already sanitizes it, and `setHTML` sanitizes it again
(scripts, event handlers...), whatever its origin. Commit messages are plain text on GitHub
and are shown as such. URLs used in `href`s go through `safeUrl` (`https:` only).

## Card status

The status dot of a version (before the card's title for a single version, at the end of its
row in a chain) is the least advanced status of its PRs (`STATUS_ORDER` in `main.js`: error,
draft, open, r+, staged, closed, merged), each PR's status being its GitHub state refined by
its mergebot state. The color identifies it at a glance; the dot's tooltip spells out each
PR's status, and it links to the mergebot page. Statuses are per version rather than per
repository: community and enterprise PRs of a version normally share them. Their checks are
merged into one list, a check whose state differs between them being listed once per
repository.

## Refreshing

- On page load, every 5 minutes, and with "⟳ Refresh": each open entry is refreshed
  independently (`POST /api/entries/:id/refresh`), so cards update as their data comes.
- A card being refreshed shows a spinner; a failed refresh keeps the last data and shows
  "⚠ refresh failed" (error on hover).
- Unread messages: count of comments + reviews minus the count when last read, per PR. Reading
  happens when the PR link is clicked or the "Conversation" tab is opened. PRs joining an entry
  on refresh (new forward ports, counterparts) start unread if open.

## Limitations

- Lists of the detail panel are capped at 100 items (GitHub's page size).
- Overridden checks (e.g. `ci/security` overridden by the security team) still show as failed:
  overrides are only known to the mergebot.
- Only `odoo/odoo` and `odoo/enterprise` PRs can be added.
