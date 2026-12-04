import { closeDetails, isDetailsOpen, openDetails, updateDetails } from "./details.js";
import {
    api,
    CHECK_ICONS,
    formatRelativeDate,
    getKey,
    h,
    REPO_LABELS,
    safeUrl,
} from "./utils.js";

/**
 * @typedef {"failure" | "neutral" | "pending" | "success"} CheckState
 *
 * @typedef {{ description?: string, name: string, state: CheckState, url: string | null }} Check
 *
 * @typedef {{
 *  addedAt: string;
 *  branch: string;
 *  column: string;
 *  done: boolean;
 *  error?: string;
 *  id: string;
 *  refreshedAt: string;
 *  versions: Version[];
 * }} Entry
 *
 * @typedef {{
 *  branch: string;
 *  pullRequests: PullRequest[];
 *  runbot: { state: CheckState, url: string } | null;
 *  target: string;
 * }} Version
 *
 * @typedef {{
 *  baseRef: string;
 *  checks: Check[];
 *  headRef: string;
 *  isDraft: boolean;
 *  lastActivityAt?: string;
 *  mergebot?: {
 *      approved: boolean,
 *      state: "blocked" | "closed" | "error" | "merged" | "ready" | "staged",
 *      url: string,
 *  } | null;
 *  messages: number;
 *  number: number;
 *  readMessages: number;
 *  repo: string;
 *  state: "CLOSED" | "MERGED" | "OPEN";
 *  title: string;
 *  updatedAt: string;
 *  url: string;
 * }} PullRequest
 */

/**
 * Handlers of clicks on `[data-action]` elements, receiving the id of the closest entry (if any)
 * and the clicked element. New actions only need a `data-action` attribute and a handler here.
 *
 * @type {Record<string, (entryId: string | undefined, target: HTMLElement) => any>}
 */
const ACTIONS = {
    "close-add-dialog": () => addDialog.close(),
    "copy-branch": async (entryId, target) => {
        await navigator.clipboard.writeText(getEntry(entryId).branch);
        target.textContent = "✓";
        target.classList.add("copied");
        setTimeout(() => {
            target.textContent = "⧉";
            target.classList.remove("copied");
        }, 1000);
    },
    delete: async (entryId) => {
        const entry = getEntry(entryId);
        // Closed entries are no longer followed: no need to confirm
        if (isClosed(entry) || confirm(`Remove "${entry.branch}" from the list?`)) {
            await api("DELETE", `/entries/${entryId}`);
            entries = entries.filter((entry) => entry.id !== entryId);
            if (isDetailsOpen(entryId)) {
                closeDetails();
            }
            render();
        }
    },
    "open-add-dialog": (_, target) => {
        const column = COLUMNS.find(({ id }) => id === target.dataset.column) || COLUMNS[0];
        addForm.reset();
        addForm.dataset.column = column.id;
        addDialog.querySelector("h2").textContent = `Add to “${column.label}”`;
        setAddError(null);
        addDialog.showModal();
    },
    "open-pr": (entryId, target) => markRead(entryId, target.dataset.key),
    "refresh-all": () => refreshAll(),
};
/**
 * Pills shown for the checks of a PR, in order. Neutral checks (skipped, cancelled) are
 * counted as passed since they don't block anything.
 *
 * @type {{ id: CheckState, label: string, states: CheckState[] }[]}
 */
const CHECK_CATEGORIES = [
    { id: "success", label: "passed", states: ["success", "neutral"] },
    { id: "pending", label: "running", states: ["pending"] },
    { id: "failure", label: "failed", states: ["failure"] },
];
/** Board columns; ids match the server's `COLUMNS`. */
const COLUMNS = [
    { id: "mine", label: "My pull requests" },
    { id: "review", label: "Review" },
];
/** Mergebot states shown instead of "open"/"r+" (they imply "r+") */
const MERGEBOT_LABELS = { error: "error", staged: "staged" };
const MERGEBOT_URL = "https://mergebot.odoo.com";
const REFRESH_INTERVAL = 5 * 60_000;
const STATE_LABELS = { CLOSED: "closed", MERGED: "merged", OPEN: "open" };
/** Status labels that aren't valid CSS class names */
const STATUS_CLASSES = { "r+": "approved" };
/** From least to most advanced: a pair shows the least advanced status of its PRs. */
const STATUS_ORDER = ["error", "draft", "open", "r+", "staged", "closed", "merged"];

/**
 * Target of the first version: the base branch of the whole chain.
 *
 * @param {Entry} entry
 */
function getBaseBranch(entry) {
    return entry.versions[0]?.target || "";
}

/**
 * Checks of several PRs, as one list: a check with the same state in all of them is listed
 * once, others once per PR, prefixed with its repository.
 *
 * @param {PullRequest[]} prs
 * @returns {Check[]}
 */
function getChecks(prs) {
    /** @type {Map<string, { check: Check, pr: PullRequest }[]>} */
    const byName = new Map();
    for (const pr of prs) {
        for (const check of pr.checks) {
            byName.set(check.name, [...(byName.get(check.name) || []), { check, pr }]);
        }
    }
    return [...byName.values()].flatMap((items) => {
        if (items.every(({ check }) => check.state === items[0].check.state)) {
            return [items[0].check];
        }
        return items.map(({ check, pr }) => ({
            ...check,
            name: `${REPO_LABELS[pr.repo] || pr.repo} ${check.name}`,
        }));
    });
}

/**
 * @param {string} entryId
 */
function getEntry(entryId) {
    return entries.find((entry) => entry.id === entryId);
}

/**
 * @param {Entry} entry
 */
function getPullRequests(entry) {
    return entry.versions.flatMap((version) => version.pullRequests);
}

/**
 * Status of a set of PRs: the least advanced status among them (see `STATUS_ORDER`).
 *
 * @param {PullRequest[]} prs
 */
function getStatus(prs) {
    const statuses = prs.map(getPullRequestStatus);
    return statuses.reduce(
        (least, status) =>
            STATUS_ORDER.indexOf(status.label) < STATUS_ORDER.indexOf(least.label)
                ? status
                : least,
        statuses[0]
    );
}

/**
 * Latest PR creation or message date of an entry, as an ISO string. Entries saved before that
 * date was tracked fall back to GitHub's `updatedAt` until their next refresh.
 *
 * @param {Entry} entry
 */
function getLastActivity(entry) {
    const dates = getPullRequests(entry).map((pr) => pr.lastActivityAt || pr.updatedAt);
    return dates.filter(Boolean).sort().at(-1) || "";
}

/**
 * Status of a PR: its GitHub state, refined by its mergebot state while open.
 *
 * @param {PullRequest} pr
 * @returns {{ label: string, title: string }}
 */
function getPullRequestStatus(pr) {
    if (pr.state !== "OPEN") {
        return { label: STATE_LABELS[pr.state], title: "" };
    }
    if (pr.isDraft) {
        return { label: "draft", title: "Draft" };
    }
    const mergebot = pr.mergebot;
    if (!mergebot) {
        return { label: "open", title: "Unknown to the mergebot" };
    }
    if (MERGEBOT_LABELS[mergebot.state]) {
        return { label: MERGEBOT_LABELS[mergebot.state], title: `Mergebot: ${mergebot.state}` };
    }
    return mergebot.approved
        ? { label: "r+", title: "Mergebot: approved, blocked" }
        : { label: "open", title: "Mergebot: not approved" };
}

/**
 * @param {PullRequest} pr
 */
function getUnreadCount(pr) {
    return Math.max(pr.messages - pr.readMessages, 0);
}

/**
 * @param {Entry} entry
 */
function getTitle(entry) {
    return getPullRequests(entry)[0]?.title || entry.branch;
}

/**
 * @param {Entry} entry
 */
function hasBasePrefix(entry) {
    const base = getBaseBranch(entry);
    return !base || entry.branch.startsWith(`${base}-`);
}

/**
 * @param {Entry} entry
 */
function isClosed(entry) {
    return getPullRequests(entry).every((pr) => pr.state !== "OPEN");
}

/**
 * Whether all the open PRs of an entry are ready for review: not drafts, all checks passed
 * and not approved yet.
 *
 * @param {Entry} entry
 */
function isReadyForReview(entry) {
    const openPrs = getPullRequests(entry).filter((pr) => pr.state === "OPEN");
    return (
        openPrs.length > 0 &&
        openPrs.every(
            (pr) =>
                !pr.isDraft &&
                !pr.mergebot?.approved &&
                pr.checks.length > 0 &&
                pr.checks.every((check) => ["neutral", "success"].includes(check.state))
        )
    );
}

/**
 * @param {string} entryId
 * @param {string} key of the PR to mark as read (see `getKey`)
 */
async function markRead(entryId, key) {
    const pr = getPullRequests(getEntry(entryId) || { versions: [] }).find(
        (pr) => getKey(pr) === key
    );
    if (pr && getUnreadCount(pr)) {
        updateEntry(await api("POST", `/entries/${entryId}/read`, { key }));
    }
}

/**
 * Places a popover right below the element that opened it.
 *
 * @param {HTMLElement} popover
 */
function positionPopover(popover) {
    const invoker = document.querySelector(`[popovertarget="${popover.id}"]`);
    if (!invoker) {
        return;
    }
    const rect = invoker.getBoundingClientRect();
    popover.style.left = `${rect.left}px`;
    popover.style.top = `${rect.bottom + 2}px`;
}

/**
 * @param {string} entryId
 */
async function refresh(entryId) {
    if (loadingIds.has(entryId)) {
        return;
    }
    loadingIds.add(entryId);
    render();
    try {
        /** @type {{ entry: Entry | null, removed: string[] }} */
        const result = await api("POST", `/entries/${entryId}/refresh`);
        const removedIds = result.entry ? result.removed : [entryId];
        entries = entries.filter((entry) => !removedIds.includes(entry.id));
        if (removedIds.some((id) => isDetailsOpen(id))) {
            closeDetails();
        }
        if (result.entry) {
            updateEntry(result.entry);
        }
    } finally {
        loadingIds.delete(entryId);
        render();
    }
}

async function refreshAll() {
    refreshing = true;
    renderRefreshTimer();
    try {
        await Promise.all(entries.filter((entry) => !entry.done).map((e) => refresh(e.id)));
    } finally {
        lastRefreshAt = Date.now();
        refreshing = false;
        renderRefreshTimer();
    }
}

function render() {
    const openPopoverId = document.querySelector(":popover-open")?.id;
    // Open entries first, then closed ones; most recently updated first in both
    const sorted = entries.toSorted(
        (a, b) =>
            isClosed(a) - isClosed(b) || getLastActivity(b).localeCompare(getLastActivity(a))
    );
    document
        .getElementById("board")
        .replaceChildren(
            ...COLUMNS.map((column) =>
                renderColumn(
                    column,
                    sorted.filter((entry) => entry.column === column.id)
                )
            )
        );
    if (openPopoverId) {
        document.getElementById(openPopoverId)?.showPopover();
    }
}

/**
 * Renders the branch name, with its base branch prefix highlighted if it has one.
 *
 * @param {Entry} entry
 */
function renderBranch(entry) {
    const base = getBaseBranch(entry);
    if (!hasBasePrefix(entry)) {
        return h("code", { class: "branch", title: entry.branch }, entry.branch);
    }
    return h(
        "code",
        { class: "branch", title: entry.branch },
        h("strong", { class: "base", title: `Targets ${base}` }, base),
        entry.branch.slice(base.length)
    );
}

/**
 * @param {Check} check
 */
function renderCheck(check) {
    const url = safeUrl(check.url);
    return h(
        "li",
        {},
        h(
            url ? "a" : "span",
            { class: check.state, href: url, target: "_blank" },
            `${CHECK_ICONS[check.state]} ${check.name}`
        ),
        check.description && h("span", { class: "muted" }, check.description)
    );
}

/**
 * Renders one pill per check category, each opening the list of its checks in a popover.
 *
 * @param {Check[]} checks
 * @param {string} key unique among all rendered check lists, to identify the popovers
 */
function renderChecks(checks, key) {
    if (!checks.length) {
        return h("span", { class: "muted" }, "no checks");
    }
    return CHECK_CATEGORIES.map((category) => {
        const categoryChecks = checks
            .filter((check) => category.states.includes(check.state))
            .sort((a, b) => a.name.localeCompare(b.name));
        if (!categoryChecks.length) {
            return null;
        }
        const popoverId = `checks-${key}-${category.id}`;
        return [
            h(
                "button",
                {
                    type: "button",
                    class: `check ${category.id}`,
                    popovertarget: popoverId,
                    title: `${categoryChecks.length} ${category.label}`,
                },
                `${CHECK_ICONS[category.id]} ${categoryChecks.length}`
            ),
            h(
                "ul",
                { id: popoverId, class: "check-list", popover: "auto" },
                categoryChecks.map(renderCheck)
            ),
        ];
    });
}

/**
 * @param {{ id: string, label: string }} column
 * @param {Entry[]} columnEntries
 */
function renderColumn(column, columnEntries) {
    return h(
        "section",
        { class: "column" },
        h(
            "header",
            {},
            h(
                "h3",
                {},
                column.label,
                " ",
                h("span", { class: "count" }, columnEntries.filter((e) => !isClosed(e)).length)
            ),
            h(
                "button",
                {
                    type: "button",
                    class: "primary",
                    "data-action": "open-add-dialog",
                    "data-column": column.id,
                    title: `Add a pull request to “${column.label}”`,
                },
                "+ Add"
            )
        ),
        h(
            "ul",
            { class: "entries" },
            columnEntries.length
                ? columnEntries.map(renderEntry)
                : h("li", { class: "empty" }, "Nothing here.")
        )
    );
}

/**
 * A single version (a PR targeting master, or not handled by the mergebot) shows its statuses
 * on the card itself; a forward-port chain shows them on each version.
 *
 * @param {Entry} entry
 */
function renderEntry(entry) {
    const closed = isClosed(entry);
    const single = entry.versions.length === 1 ? entry.versions[0] : null;
    return h(
        "li",
        {
            class: [
                "entry",
                closed && "closed",
                loadingIds.has(entry.id) && "loading",
                isDetailsOpen(entry.id) && "selected",
            ]
                .filter(Boolean)
                .join(" "),
            title: entry.done ? "Closed or merged: no longer refreshed" : null,
            "data-entry-id": entry.id,
        },
        h(
            "div",
            { class: "entry-header" },
            single && renderStatus(single.pullRequests),
            h("span", { class: "title", title: getTitle(entry) }, getTitle(entry)),
            h(
                "span",
                { class: "actions" },
                renderLastActivity(entry),
                h(
                    "button",
                    {
                        type: "button",
                        "data-action": "delete",
                        class: closed ? "danger highlighted" : "danger",
                        title: "Remove from the list",
                    },
                    "✕"
                )
            )
        ),
        h(
            "div",
            { class: "entry-meta" },
            !hasBasePrefix(entry) &&
                h(
                    "span",
                    { title: `Targets ${getBaseBranch(entry)}` },
                    h("strong", { class: "base" }, getBaseBranch(entry)),
                    " ←"
                ),
            renderBranch(entry),
            h(
                "button",
                {
                    type: "button",
                    class: "copy",
                    "data-action": "copy-branch",
                    title: "Copy branch name",
                },
                "⧉"
            ),
            single && h("span", { class: "checks" }, renderVersionChecks(entry, single)),
            entry.error && h("span", { class: "error", title: entry.error }, "⚠ refresh failed")
        ),
        single
            ? h(
                  "div",
                  { class: "pull-requests" },
                  single.pullRequests.map((pr) =>
                      h("div", { class: "pull-request" }, renderPullRequest(pr))
                  )
              )
            : renderVersions(entry),
        isReadyForReview(entry) &&
            h(
                "div",
                {
                    class: "ready-for-review",
                    title: "Open, not a draft, all checks passed and not approved yet",
                },
                "ready for review"
            )
    );
}

/**
 * @param {Entry} entry
 */
function renderLastActivity(entry) {
    const date = getLastActivity(entry);
    if (!date) {
        return null;
    }
    return h(
        "time",
        {
            class: "last-activity",
            datetime: date,
            title: `Last update: ${new Date(date).toLocaleString()}`,
        },
        formatRelativeDate(new Date(date))
    );
}

/**
 * Repository, number and messages of a PR.
 *
 * @param {PullRequest} pr
 */
function renderPullRequest(pr) {
    const unread = getUnreadCount(pr);
    return [
        h("span", { class: "repo" }, REPO_LABELS[pr.repo] || pr.repo),
        h(
            "a",
            {
                href: safeUrl(pr.url),
                target: "_blank",
                "data-action": "open-pr",
                "data-key": getKey(pr),
                title: pr.title,
            },
            `#${pr.number}`
        ),
        h(
            "span",
            {
                class: unread ? "messages unread" : "messages",
                title: unread
                    ? `${pr.messages} messages, ${unread} new`
                    : `${pr.messages} messages`,
            },
            `💬 ${pr.messages}`,
            unread > 0 && h("span", { class: "badge" }, `+${unread}`)
        ),
    ];
}

function renderRefreshTimer() {
    let text = "never refreshed";
    if (refreshing) {
        text = "refreshing…";
    } else if (lastRefreshAt) {
        const seconds = Math.floor((Date.now() - lastRefreshAt) / 1000);
        const minutes = Math.floor(seconds / 60);
        text = `refreshed ${minutes ? `${minutes}m ` : ""}${seconds % 60}s ago`;
    }
    refreshTimer.textContent = text;
}

/**
 * Status dot of a set of PRs, linking to the mergebot page of the first one.
 *
 * @param {PullRequest[]} prs
 */
function renderStatus(prs) {
    const status = getStatus(prs);
    if (!status) {
        return null;
    }
    const title = prs
        .map((pr) => {
            const { label, title } = getPullRequestStatus(pr);
            return `${REPO_LABELS[pr.repo] || pr.repo} #${pr.number}: ${label}${
                title ? ` (${title})` : ""
            }`;
        })
        .join("\n");
    const url = safeUrl(`${MERGEBOT_URL}/${prs[0].repo}/pull/${prs[0].number}`);
    return h(url ? "a" : "span", {
        class: `status-dot ${STATUS_CLASSES[status.label] || status.label}`,
        href: url,
        target: "_blank",
        title,
    });
}

/**
 * Check pills of the PRs of a version, then the pill of its Runbot bundle, while it's open.
 *
 * @param {Entry} entry
 * @param {Version} version
 */
function renderVersionChecks(entry, version) {
    const open = version.pullRequests.some((pr) => pr.state === "OPEN");
    return [
        open && renderChecks(getChecks(version.pullRequests), `${entry.id}-${version.target}`),
        open &&
            version.runbot &&
            h(
                "a",
                {
                    class: `check ${version.runbot.state}`,
                    href: safeUrl(version.runbot.url),
                    target: "_blank",
                    title: `Runbot bundle, last batch: ${version.runbot.state}`,
                },
                `${CHECK_ICONS[version.runbot.state]} runbot`
            ),
    ];
}

/**
 * One row per version of a forward-port chain, then the targets it isn't forward-ported to
 * yet. Clicking a row shows its PRs in the details panel.
 *
 * @param {Entry} entry
 */
function renderVersions(entry) {
    const pending = entry.versions.filter((version) => !version.pullRequests.length);
    return h(
        "div",
        { class: "versions" },
        entry.versions
            .filter((version) => version.pullRequests.length)
            .map((version) => {
                const key = getKey(
                    version.pullRequests.find((pr) => pr.state === "OPEN") ||
                        version.pullRequests[0]
                );
                return h(
                    "div",
                    {
                        class: [
                            "version",
                            version.pullRequests.every((pr) => pr.state !== "OPEN") &&
                                "closed",
                            isDetailsOpen(entry.id, key) && "selected",
                        ]
                            .filter(Boolean)
                            .join(" "),
                        "data-key": key,
                    },
                    h("strong", { class: "target", title: version.branch }, version.target),
                    h(
                        "span",
                        { class: "version-prs" },
                        version.pullRequests.map((pr) =>
                            h("span", { class: "pull-request" }, renderPullRequest(pr))
                        )
                    ),
                    h(
                        "span",
                        { class: "checks" },
                        renderStatus(version.pullRequests),
                        renderVersionChecks(entry, version)
                    )
                );
            }),
        pending.length > 0 &&
            h(
                "div",
                { class: "version pending", title: "Not forward-ported yet" },
                h("span", { class: "target" }, "→"),
                h("span", {}, pending.map((version) => version.target).join(", "))
            )
    );
}

/**
 * @param {string | null} message
 */
function setAddError(message) {
    const errorEl = addForm.querySelector(".error");
    errorEl.hidden = !message;
    errorEl.textContent = message || "";
}

/**
 * @param {Entry} entry
 */
function updateEntry(entry) {
    const index = entries.findIndex(({ id }) => id === entry.id);
    if (index >= 0) {
        entries[index] = entry;
    } else {
        entries.push(entry);
    }
    updateDetails(entry);
    render();
}

const addDialog = document.getElementById("add-dialog");
const addForm = addDialog.querySelector("form");
const loadingIds = new Set();
const refreshTimer = document.getElementById("refresh-timer");
/** @type {Entry[]} */
let entries = [];
/** @type {number | null} */
let lastRefreshAt = null;
let refreshing = false;

document.addEventListener("click", async (event) => {
    const target = event.target.closest("[data-action]");
    if (!target) {
        // Clicking a card outside of its links and buttons opens its details
        const card = event.target.closest(".entry");
        if (card && !event.target.closest("a, button, [popover]")) {
            const entry = getEntry(card.dataset.entryId);
            const key = event.target.closest(".version[data-key]")?.dataset.key;
            if (isDetailsOpen(entry.id, key)) {
                closeDetails();
            } else {
                openDetails(entry, key);
            }
        }
        return;
    }
    const entryId = target.closest("[data-entry-id]")?.dataset.entryId;
    try {
        await ACTIONS[target.dataset.action]?.(entryId, target);
    } catch (error) {
        alert(error.message);
    }
});

document.addEventListener("details:change", () => render());
document.addEventListener("details:conversation-opened", (event) =>
    markRead(event.detail.entryId, event.detail.key)
);

// "beforetoggle" doesn't bubble: listen to it during capture
document.addEventListener(
    "beforetoggle",
    (event) => {
        if (event.newState === "open") {
            positionPopover(event.target);
        }
    },
    true
);
document.addEventListener(
    "scroll",
    () => {
        const popover = document.querySelector(":popover-open");
        if (popover) {
            positionPopover(popover);
        }
    },
    { capture: true, passive: true }
);

addForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const submitButton = addForm.querySelector("[type=submit]");
    submitButton.disabled = true;
    setAddError(null);
    try {
        updateEntry(
            await api("POST", "/entries", {
                column: addForm.dataset.column,
                query: addForm.elements.query.value,
            })
        );
        addDialog.close();
    } catch (error) {
        setAddError(error.message);
    } finally {
        submitButton.disabled = false;
    }
});

entries = await api("GET", "/entries");
render();
setInterval(refreshAll, REFRESH_INTERVAL);
setInterval(renderRefreshTimer, 1000);
await refreshAll();
