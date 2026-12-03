import { closeDetails, isDetailsOpen, openDetails, updateDetails } from "./details.js";
import { api, CHECK_ICONS, formatRelativeDate, h, safeUrl } from "./utils.js";

/**
 * @typedef {"failure" | "neutral" | "pending" | "success"} CheckState
 *
 * @typedef {{ description?: string, name: string, state: CheckState, url: string | null }} Check
 *
 * @typedef {{
 *  addedAt: string;
 *  branch: string;
 *  column: string;
 *  error?: string;
 *  id: string;
 *  pullRequests: PullRequest[];
 *  refreshedAt: string;
 *  runbot?: { state: CheckState, url: string } | null;
 * }} Entry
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
    "open-pr": (entryId) => markRead(entryId),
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
const REFRESH_INTERVAL = 5 * 60_000;
const REPO_LABELS = { "odoo/enterprise": "ENT", "odoo/odoo": "COM" };
const STATE_LABELS = { CLOSED: "closed", MERGED: "merged", OPEN: "open" };
/** Status labels that aren't valid CSS class names */
const STATUS_CLASSES = { "r+": "approved" };
/** From least to most advanced: a pair shows the least advanced status of its PRs. */
const STATUS_ORDER = ["error", "draft", "open", "r+", "staged", "closed", "merged"];

/**
 * @param {Entry} entry
 */
function getBaseBranch(entry) {
    return entry.pullRequests[0]?.baseRef || "";
}

/**
 * @param {string} entryId
 */
function getEntry(entryId) {
    return entries.find((entry) => entry.id === entryId);
}

/**
 * Status of an entry: the least advanced status of its PRs (see `STATUS_ORDER`).
 *
 * @param {Entry} entry
 */
function getEntryStatus(entry) {
    const statuses = entry.pullRequests.map(getPullRequestStatus);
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
    const dates = entry.pullRequests.map((pr) => pr.lastActivityAt || pr.updatedAt);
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
function hasBasePrefix(entry) {
    const base = getBaseBranch(entry);
    return !base || entry.branch.startsWith(`${base}-`);
}

/**
 * @param {Entry} entry
 */
function isClosed(entry) {
    return entry.pullRequests.every((pr) => pr.state !== "OPEN");
}

/**
 * Whether all the open PRs of an entry are ready for review: not drafts, all checks passed
 * and not approved yet.
 *
 * @param {Entry} entry
 */
function isReadyForReview(entry) {
    const openPrs = entry.pullRequests.filter((pr) => pr.state === "OPEN");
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
 */
async function markRead(entryId) {
    if (getEntry(entryId)?.pullRequests.some(getUnreadCount)) {
        updateEntry(await api("POST", `/entries/${entryId}/read`));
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
        /** @type {Entry[]} the entry, followed by forward ports it brought in */
        const updatedEntries = await api("POST", `/entries/${entryId}/refresh`);
        for (const entry of updatedEntries) {
            updateEntry(entry);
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
        await Promise.all(entries.filter((entry) => !isClosed(entry)).map((e) => refresh(e.id)));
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
 * @param {Entry} entry
 */
function renderEntry(entry) {
    const closed = isClosed(entry);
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
            title: closed ? "Closed or merged: no longer refreshed" : null,
            "data-entry-id": entry.id,
        },
        h(
            "div",
            { class: "entry-header" },
            renderStatus(entry),
            h(
                "span",
                { class: "title", title: entry.pullRequests[0]?.title || entry.branch },
                entry.pullRequests[0]?.title || entry.branch
            ),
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
            entry.runbot &&
                h(
                    "a",
                    {
                        class: `check ${entry.runbot.state}`,
                        href: safeUrl(entry.runbot.url),
                        target: "_blank",
                        title: `Runbot bundle, last batch: ${entry.runbot.state}`,
                    },
                    `${CHECK_ICONS[entry.runbot.state]} runbot`
                ),
            entry.error && h("span", { class: "error", title: entry.error }, "⚠ refresh failed")
        ),
        h("div", { class: "pull-requests" }, entry.pullRequests.map(renderPullRequest)),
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
 * @param {PullRequest} pr
 */
function renderPullRequest(pr) {
    const unread = getUnreadCount(pr);
    return h(
        "div",
        { class: "pull-request" },
        h("span", { class: "repo" }, REPO_LABELS[pr.repo] || pr.repo),
        h(
            "a",
            {
                href: safeUrl(pr.url),
                target: "_blank",
                "data-action": "open-pr",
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
        h(
            "span",
            { class: "checks" },
            renderChecks(pr.checks, `${pr.repo.replace("/", "-")}-${pr.number}`)
        )
    );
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
 * @param {Entry} entry
 */
function renderStatus(entry) {
    const status = getEntryStatus(entry);
    if (!status) {
        return null;
    }
    const title = entry.pullRequests
        .map((pr) => {
            const { label, title } = getPullRequestStatus(pr);
            return `${REPO_LABELS[pr.repo] || pr.repo} #${pr.number}: ${label}${
                title ? ` (${title})` : ""
            }`;
        })
        .join("\n");
    const url = safeUrl(entry.pullRequests[0].mergebot?.url);
    return h(url ? "a" : "span", {
        class: `status-dot ${STATUS_CLASSES[status.label] || status.label}`,
        href: url,
        target: "_blank",
        title,
    });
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
            if (isDetailsOpen(entry.id)) {
                closeDetails();
            } else {
                openDetails(entry);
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
    markRead(event.detail.entryId)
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
