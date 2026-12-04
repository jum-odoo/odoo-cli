/**
 * Details panel of an entry, on the right half of the screen. GitHub details are fetched on
 * demand and cached in IndexedDB along with the PR's `updatedAt`: cached details are shown
 * right away, and fetched again only if the PR changed since (or on "refresh").
 *
 * @typedef {import("./main.js").Entry} Entry
 * @typedef {import("./main.js").PullRequest} PullRequest
 * @typedef {import("./main.js").Version} Version
 *
 * @typedef {{
 *  additions: number;
 *  author: string;
 *  bodyHtml: string;
 *  changedFiles: number;
 *  commits: {
 *      additions: number;
 *      body: string;
 *      deletions: number;
 *      headline: string;
 *      sha: string;
 *      url: string;
 *  }[];
 *  deletions: number;
 *  files: { additions: number, deletions: number, path: string }[];
 *  messages: {
 *      author: string;
 *      bodyHtml: string;
 *      date: string;
 *      kind: "comment" | "review" | "review-comment";
 *      path?: string;
 *      state?: string;
 *      url?: string;
 *  }[];
 *  number: number;
 *  repo: string;
 *  reviewers: { login: string, state: string }[];
 *  title: string;
 *  url: string;
 * }} PullRequestDetails
 *
 * @typedef {{
 *  details?: PullRequestDetails;
 *  error?: Error;
 *  loading: boolean;
 *  updatedAt?: string;
 * }} DetailsState
 */

import { cacheGet, cacheSet } from "./cache.js";
import {
    api,
    CHECK_ICONS,
    formatRelativeDate,
    getKey,
    h,
    REPO_LABELS,
    renderHtml,
    safeUrl,
} from "./utils.js";

/**
 * Handlers of clicks on `[data-details-action]` elements of the panel.
 *
 * @type {Record<string, (target: HTMLElement) => any>}
 */
const ACTIONS = {
    close: () => closeDetails(),
    refresh: () => load(getPullRequest(), true),
    "select-pr": (target) => {
        state.key = target.dataset.key;
        render();
    },
    "select-tab": (target) => {
        state.tab = target.dataset.tab;
        render();
        if (state.tab === "conversation") {
            document.dispatchEvent(
                new CustomEvent("details:conversation-opened", {
                    detail: { entryId: state.entry.id, key: getKey(getPullRequest()) },
                })
            );
        }
    },
};
const CACHE_STORE = "details";
const REVIEW_STATES = {
    APPROVED: "approved",
    CHANGES_REQUESTED: "changes requested",
    COMMENTED: "commented",
    DISMISSED: "dismissed",
    PENDING: "pending",
    REQUESTED: "requested",
};
const TABS = [
    { id: "overview", label: "Overview" },
    { id: "conversation", label: "Conversation", count: (d) => d.messages.length },
    { id: "commits", label: "Commits", count: (d) => d.commits.length },
    { id: "files", label: "Files changed", count: (d) => d.files.length },
];

/**
 * Closes the panel. Like `openDetails`, dispatches "details:change" on the document.
 */
export function closeDetails() {
    state.entry = null;
    render();
    document.dispatchEvent(new CustomEvent("details:change"));
}

/**
 * @param {PullRequestDetails} details
 * @param {PullRequest} pr
 */
function getContent(details, pr) {
    switch (state.tab) {
        case "conversation":
            return renderConversation(details);
        case "commits":
            return renderCommits(details);
        case "files":
            return renderFiles(details, pr);
        default:
            return renderOverview(details, pr);
    }
}

/**
 * PR shown by default: the first open one, i.e. of the least advanced version of the chain,
 * else the last one.
 *
 * @param {Entry} entry
 */
function getDefaultPullRequest(entry) {
    const prs = entry.versions.flatMap((version) => version.pullRequests);
    return prs.find((pr) => pr.state === "OPEN") || prs.at(-1);
}

/**
 * @returns {PullRequest | undefined}
 */
function getPullRequest() {
    if (!state.entry) {
        return undefined;
    }
    const prs = state.entry.versions.flatMap((version) => version.pullRequests);
    return prs.find((pr) => getKey(pr) === state.key) || getDefaultPullRequest(state.entry);
}

/**
 * @param {string} entryId
 * @param {string} [key] also requires the shown PR to be this one
 */
export function isDetailsOpen(entryId, key) {
    return state.entry?.id === entryId && (!key || getKey(getPullRequest()) === key);
}

/**
 * Makes the details of a PR available in `cache`: from IndexedDB first, then from the server
 * if they are missing, outdated or `force`d. Re-renders the panel as they come.
 *
 * @param {PullRequest} pr
 * @param {boolean} [force]
 */
async function load(pr, force = false) {
    const key = getKey(pr);
    if (!cache.has(key)) {
        cache.set(key, { loading: false });
    }
    const current = cache.get(key);
    if (current.loading || (!force && current.details && current.updatedAt === pr.updatedAt)) {
        return;
    }
    current.loading = true;
    if (!current.details) {
        const stored = await cacheGet(CACHE_STORE, key);
        if (stored) {
            Object.assign(current, stored);
            if (!force && stored.updatedAt === pr.updatedAt) {
                current.loading = false;
                renderIfShown(key);
                return;
            }
            renderIfShown(key);
        }
    }
    try {
        current.details = await api("GET", `/pull-requests/${pr.repo}/${pr.number}`);
        current.updatedAt = pr.updatedAt;
        delete current.error;
        cacheSet(CACHE_STORE, key, { details: current.details, updatedAt: pr.updatedAt });
    } catch (error) {
        current.error = error;
    } finally {
        current.loading = false;
        renderIfShown(key);
    }
}

/**
 * @param {Entry} entry
 * @param {string} [key] key of the PR to show (see `getKey`), defaults to the one shown if
 *  the entry was already open, else to `getDefaultPullRequest`
 */
export function openDetails(entry, key) {
    if (state.entry?.id !== entry.id) {
        state.key = undefined;
        state.tab = "overview";
    }
    if (key) {
        state.key = key;
    }
    state.entry = entry;
    render();
    document.dispatchEvent(new CustomEvent("details:change"));
}

function render() {
    document.body.classList.toggle("details-open", Boolean(state.entry));
    const pr = getPullRequest();
    if (!pr) {
        panel.replaceChildren();
        return;
    }
    load(pr);
    const current = cache.get(getKey(pr));
    panel.replaceChildren(renderHeader(pr, current), renderBody(current, pr));
}

/**
 * @param {DetailsState} current
 * @param {PullRequest} pr
 */
function renderBody({ details, error }, pr) {
    if (!details) {
        return error
            ? h("p", { class: "error details-body" }, error.message)
            : h("p", { class: "muted details-body" }, "Loading…");
    }
    return h(
        "div",
        { class: "details-body" },
        h(
            "nav",
            { class: "tabs" },
            TABS.map((tab) =>
                h(
                    "button",
                    {
                        type: "button",
                        class: tab.id === state.tab ? "active" : null,
                        "data-details-action": "select-tab",
                        "data-tab": tab.id,
                    },
                    tab.label,
                    tab.count && h("span", { class: "count" }, tab.count(details))
                )
            )
        ),
        h("div", { class: "tab-content" }, getContent(details, pr))
    );
}

/**
 * @param {PullRequestDetails} details
 */
function renderCommits(details) {
    return h(
        "ol",
        { class: "commits" },
        details.commits.map((commit) =>
            h(
                "li",
                {},
                h(
                    "div",
                    { class: "commit-header" },
                    h("strong", {}, commit.headline),
                    renderDiffStat(commit.additions, commit.deletions),
                    h(
                        "a",
                        { class: "sha", href: safeUrl(commit.url), target: "_blank" },
                        commit.sha.slice(0, 8)
                    )
                ),
                commit.body && h("pre", { class: "text muted" }, commit.body)
            )
        )
    );
}

/**
 * @param {PullRequestDetails} details
 */
function renderConversation(details) {
    if (!details.messages.length) {
        return h("p", { class: "muted" }, "No messages.");
    }
    return h(
        "ol",
        { class: "messages-list" },
        details.messages.map((message) =>
            h(
                "li",
                { class: message.kind },
                h(
                    "div",
                    { class: "message-header" },
                    h("strong", {}, message.author),
                    message.state &&
                        h(
                            "span",
                            { class: `review-state ${message.state.toLowerCase()}` },
                            REVIEW_STATES[message.state] || message.state
                        ),
                    message.path && h("code", { class: "muted" }, message.path),
                    h(
                        safeUrl(message.url) ? "a" : "span",
                        {
                            class: "muted",
                            href: safeUrl(message.url),
                            target: "_blank",
                            title: new Date(message.date).toLocaleString(),
                        },
                        formatRelativeDate(new Date(message.date))
                    )
                ),
                message.bodyHtml && renderHtml(message.bodyHtml)
            )
        )
    );
}

/**
 * @param {number} additions
 * @param {number} deletions
 */
function renderDiffStat(additions, deletions) {
    return h(
        "span",
        { class: "diff-stat" },
        h("span", { class: "additions" }, `+${additions}`),
        " ",
        h("span", { class: "deletions" }, `−${deletions}`)
    );
}

/**
 * @param {PullRequestDetails} details
 * @param {PullRequest} pr
 */
function renderFiles(details, pr) {
    return h(
        "ul",
        { class: "files" },
        details.files.map((file) =>
            h(
                "li",
                {},
                h(
                    "a",
                    { href: safeUrl(`${pr.url}/files`), target: "_blank" },
                    h("code", {}, file.path)
                ),
                renderDiffStat(file.additions, file.deletions)
            )
        )
    );
}

/**
 * @param {PullRequest} pr
 * @param {DetailsState} current
 */
function renderHeader(pr, { details, error, loading }) {
    const versions = state.entry.versions.filter((version) => version.pullRequests.length);
    const version = versions.find((version) => version.pullRequests.includes(pr));
    const loaded = Boolean(details);
    return h(
        "header",
        { class: "details-header" },
        h(
            "div",
            { class: "details-toolbar" },
            h(
                "div",
                { class: "details-navs" },
                versions.length > 1 &&
                    h(
                        "nav",
                        { class: "tabs" },
                        versions.map((other) => {
                            // Same repository as the shown PR if possible
                            const target =
                                other.pullRequests.find(({ repo }) => repo === pr.repo) ||
                                other.pullRequests[0];
                            return h(
                                "button",
                                {
                                    type: "button",
                                    class: other === version ? "active" : null,
                                    "data-details-action": "select-pr",
                                    "data-key": getKey(target),
                                    title: other.branch,
                                },
                                other.target
                            );
                        })
                    ),
                version?.pullRequests.length > 1 &&
                    h(
                        "nav",
                        { class: "tabs" },
                        version.pullRequests.map((other) =>
                            h(
                                "button",
                                {
                                    type: "button",
                                    class: other === pr ? "active" : null,
                                    "data-details-action": "select-pr",
                                    "data-key": getKey(other),
                                },
                                `${REPO_LABELS[other.repo] || other.repo} #${other.number}`
                            )
                        )
                    )
            ),
            h(
                "span",
                { class: "actions" },
                h(
                    "a",
                    { class: "button", href: safeUrl(pr.url), target: "_blank" },
                    "GitHub ↗"
                ),
                loading && details && h("span", { class: "muted" }, "updating…"),
                error && details && h("span", { class: "error", title: error.message }, "⚠"),
                h(
                    "button",
                    {
                        type: "button",
                        "data-details-action": "refresh",
                        disabled: loading,
                        title: "Reload",
                    },
                    "⟳"
                ),
                h(
                    "button",
                    { type: "button", "data-details-action": "close", title: "Close (Esc)" },
                    "✕"
                )
            )
        ),
        h("h2", {}, pr.title),
        h(
            "div",
            { class: "details-meta muted" },
            h("span", {}, `${pr.repo} #${pr.number} → ${pr.baseRef}`),
            loaded && h("span", {}, `by ${details.author}`),
            loaded && renderDiffStat(details.additions, details.deletions),
            loaded && h("span", {}, `${details.changedFiles} files`)
        )
    );
}

/**
 * @param {string} key
 */
function renderIfShown(key) {
    const pr = getPullRequest();
    if (pr && getKey(pr) === key) {
        render();
    }
}

/**
 * @param {PullRequestDetails} details
 * @param {PullRequest} pr
 */
function renderOverview(details, pr) {
    return [
        h("h3", {}, "Description"),
        details.bodyHtml
            ? renderHtml(details.bodyHtml)
            : h("p", { class: "muted" }, "No description."),
        h("h3", {}, "Statuses"),
        pr.checks.length
            ? h(
                  "ul",
                  { class: "statuses" },
                  pr.checks
                      .toSorted((a, b) => a.name.localeCompare(b.name))
                      .map((check) =>
                          h(
                              "li",
                              {},
                              h(
                                  safeUrl(check.url) ? "a" : "span",
                                  {
                                      class: check.state,
                                      href: safeUrl(check.url),
                                      target: "_blank",
                                  },
                                  `${CHECK_ICONS[check.state]} ${check.name}`
                              ),
                              check.description &&
                                  h("span", { class: "muted" }, check.description)
                          )
                      )
              )
            : h("p", { class: "muted" }, "No checks."),
        h("h3", {}, "Reviewers"),
        details.reviewers.length
            ? h(
                  "ul",
                  { class: "reviewers" },
                  details.reviewers.map((reviewer) =>
                      h(
                          "li",
                          {},
                          h("strong", {}, reviewer.login),
                          h(
                              "span",
                              { class: `review-state ${reviewer.state.toLowerCase()}` },
                              REVIEW_STATES[reviewer.state] || reviewer.state
                          )
                      )
                  )
              )
            : h("p", { class: "muted" }, "No reviewers."),
    ];
}

/**
 * Re-renders the panel if it shows the given entry, e.g. after a refresh.
 *
 * @param {Entry} entry
 */
export function updateDetails(entry) {
    if (state.entry?.id === entry.id) {
        state.entry = entry;
        render();
    }
}

/** @type {Map<string, DetailsState>} in-memory state of the details of each PR, by `getKey` */
const cache = new Map();
const panel = document.getElementById("details");
const state = {
    /** @type {Entry | null} */
    entry: null,
    /** @type {string | undefined} key of the shown PR (see `getKey`) */
    key: undefined,
    tab: "overview",
};

panel.addEventListener("click", (event) => {
    const target = event.target.closest("[data-details-action]");
    if (target) {
        ACTIONS[target.dataset.detailsAction]?.(target);
    }
});
document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.entry && !document.querySelector("dialog[open]")) {
        closeDetails();
    }
});
