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

An entry (a card) is a **branch name** with its PRs in `odoo/odoo` and/or `odoo/enterprise`
(`REPOSITORIES`): Runbot and the mergebot pair community/enterprise PRs the same way. Adding a
PR URL resolves its branch, then looks for the latest PR of that branch in each repository;
a counterpart opened later is picked up on refresh.

Entries live in `subscriptions.json` (gitignored), the **single source of truth**: rewritten
whole on every change, writes serialized (`Store.save`). It stays on the server, rather than in
the browser, because:

- browser storage is per origin, and the port is part of it: another `--port`, browser or
  profile would show an empty list;
- adding/refreshing/forward-port logic runs on the server, which would otherwise have to be
  sent the list on each call;
- a JSON file can be read, backed up and fixed by hand.

Closed/merged entries (all PRs closed or merged) are frozen: never fetched again, kept greyed
out in their column until removed (no confirmation needed for those).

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
| Next forward ports | `Forward-Port-Of: <source>` trailer in PR descriptions, via `gh search prs` | Written by the forward-port bot on every PR of a chain. |
| Markdown | GitHub's `bodyHTML` | Renders exactly as on GitHub (mentions, `#123` links...). |

Runbot's API is documented in the runbot repository (`runbot/documentation/api.md`). The
mergebot has no API: its PR page follows a fixed template (`runbot_merge/views/templates.xml`)
whose first info block reads `Blocked`/`Ready`/`Staged`/`Merged`/`Closed`/`Error`, and whose
"Review" item has class `ok`/`fail` while blocked. If that template changes, parsing silently
degrades to "unknown" (shown as open), it never breaks a refresh.

**Forward ports**: when a refresh finds an entry closed and its branch ends with `-fw`, the
open PRs of its chain are added to the same column (`Store._addForwardPorts`). Enterprise PRs
don't carry the trailer, but community and enterprise PRs share their branch, so the
enterprise counterpart is found when adding by branch.

## Rendering GitHub HTML

`renderHtml` inserts GitHub's `bodyHTML` with `Element.setHTML` (Chrome ≥ 146), the only place
where the page parses HTML. GitHub already sanitizes it, and `setHTML` sanitizes it again
(scripts, event handlers...), whatever its origin. Commit messages are plain text on GitHub
and are shown as such. URLs used in `href`s go through `safeUrl` (`https:` only).

## Card status

The dot before a card's title is the status of the pair: the least advanced status of its PRs
(`STATUS_ORDER` in `main.js`: error, draft, open, r+, staged, closed, merged), each PR's status
being its GitHub state refined by its mergebot state. The color identifies it at a glance; the
dot's tooltip spells out each PR's status, and it links to the mergebot page.

## Refreshing

- On page load, every 5 minutes, and with "⟳ Refresh": each open entry is refreshed
  independently (`POST /api/entries/:id/refresh`), so cards update as their data comes.
- A card being refreshed shows a spinner; a failed refresh keeps the last data and shows
  "⚠ refresh failed" (error on hover).
- Unread messages: count of comments + reviews minus the count when last read. Reading
  happens when the PR link is clicked or the "Conversation" tab is opened.

## Limitations

- Lists of the detail panel are capped at 100 items (GitHub's page size).
- Overridden checks (e.g. `ci/security` overridden by the security team) still show as failed:
  overrides are only known to the mergebot.
- Only `odoo/odoo` and `odoo/enterprise` PRs can be added.
