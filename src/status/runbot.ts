import { HIGHLIGHT, logger } from "../logger";
import type { Check, CheckState } from "./github";

export interface MergebotStatus {
    /** Whether the PR is approved ("r+"), as the mergebot sees it. */
    approved: boolean;
    state: MergebotState;
    url: string;
}

export interface RunbotBundle {
    /** State of the last batch, including all its builds. */
    state: CheckState;
    url: string;
}

interface RawRunbotBundle {
    id: number;
    last_batch:
        | false
        | {
              global_state: string | false;
              result: string;
              state: string;
          };
}

interface RawRunbotCommit {
    repo: string;
    statuses: {
        context: string;
        create_date: string;
        description: string;
        state: string;
        target_url: string;
    }[];
}

export type MergebotState = "blocked" | "closed" | "error" | "merged" | "ready" | "staged";

const MERGEBOT_URL = "https://mergebot.odoo.com";
/** Mergebot PR page labels (first word of its info block) */
const MERGEBOT_STATES: Record<string, MergebotState> = {
    Blocked: "blocked",
    Closed: "closed",
    Error: "error",
    Merged: "merged",
    Ready: "ready",
    Staged: "staged",
};
/**
 * First word of the info block following the PR title on a mergebot PR page, e.g.
 * `<div class="alert alert-info"><p class="alert-danger">Blocked</p>`.
 */
const RE_MERGEBOT_INFO = /<\/h1>.*?<div class="alert [^"]*">\s*(?:<p class="[^"]*">\s*)?(\w+)/s;
/** "Review" item of the to-do list of a blocked PR: class `ok` or `fail`. */
const RE_MERGEBOT_REVIEW = /<li class="(\w*)">\s*Review\s*<\/li>/;
const RUNBOT_BATCH_RESULTS: Record<string, CheckState> = {
    killed: "neutral",
    ko: "failure",
    ok: "success",
    skipped: "neutral",
    warn: "neutral",
};
const RUNBOT_PENDING_STATES = ["pending", "testing", "waiting"];
const RUNBOT_STATUS_STATES: Record<string, CheckState> = {
    error: "failure",
    failure: "failure",
    pending: "pending",
    success: "success",
};
const RUNBOT_URL = "https://runbot.odoo.com";

/**
 * Mergebot PR page: there is no API, but the page follows a fixed template.
 *
 * @param {string} repo
 * @param {number} number
 * @returns {Promise<MergebotStatus | null>} null if the mergebot doesn't know the PR
 */
export async function fetchMergebotStatus(repo: string, number: number) {
    const url = `${MERGEBOT_URL}/${repo}/pull/${number}`;
    const html = await fetchOrNull(url, "text");
    const state = html && MERGEBOT_STATES[html.match(RE_MERGEBOT_INFO)?.[1] ?? ""];
    if (!state) {
        return null;
    }
    const approved =
        state === "blocked"
            ? html.match(RE_MERGEBOT_REVIEW)?.[1] === "ok"
            : state !== "closed";
    return { approved, state, url } satisfies MergebotStatus;
}

/**
 * @param {string} branch
 * @returns {Promise<RunbotBundle | null>} null if Runbot has no batch for the branch
 */
export async function fetchRunbotBundle(branch: string) {
    const bundles = await fetchOrNull<RawRunbotBundle[]>(
        `${RUNBOT_URL}/runbot/api/bundle/${encodeURIComponent(branch)}?project_id=1`,
        "json"
    );
    const bundle = bundles?.[0];
    if (!bundle?.last_batch) {
        return null;
    }
    const { global_state, result, state } = bundle.last_batch;
    const pending = state !== "done" || RUNBOT_PENDING_STATES.includes(global_state || "");
    return {
        state: pending ? "pending" : RUNBOT_BATCH_RESULTS[result] || "neutral",
        url: `${RUNBOT_URL}/runbot/bundle/${bundle.id}`,
    } satisfies RunbotBundle;
}

/**
 * Last status of each CI context of a commit. Runbot has them before GitHub does.
 *
 * @param {string} repo GitHub repository, e.g. "odoo/odoo"
 * @param {string} sha
 * @returns {Promise<Check[]>} empty if Runbot doesn't know the commit
 */
export async function fetchRunbotChecks(repo: string, sha: string) {
    const commits = await fetchOrNull<RawRunbotCommit[]>(
        `${RUNBOT_URL}/runbot/api/commit/${sha}`,
        "json"
    );
    const repoName = repo.split("/")[1];
    /** The same sha can be returned for several repos or rebases: keep the latest statuses. */
    const statuses = new Map<string, RawRunbotCommit["statuses"][number]>();
    for (const commit of commits || []) {
        if (commit.repo !== repoName) {
            continue;
        }
        for (const status of commit.statuses) {
            const previous = statuses.get(status.context);
            if (!previous || previous.create_date < status.create_date) {
                statuses.set(status.context, status);
            }
        }
    }
    return [...statuses.values()].map(
        (status): Check => ({
            description: status.description?.trim() || undefined,
            name: status.context,
            state: RUNBOT_STATUS_STATES[status.state] || "neutral",
            url: status.target_url || null,
        })
    );
}

/**
 * @template T
 * @param {string} url
 * @param {"json" | "text"} type
 * @returns {Promise<T | null>} null on any network or HTTP error, which is logged
 */
async function fetchOrNull<T = string>(url: string, type: "json" | "text"): Promise<T | null> {
    logger.debug(`${HIGHLIGHT.magenta`<fetch>`} ${HIGHLIGHT.cyan(url)}`);
    try {
        const response = await fetch(url);
        if (!response.ok) {
            logger.debug(`${url}: HTTP ${response.status}`);
            return null;
        }
        return await response[type]();
    } catch (error) {
        logger.warn(`Could not fetch ${HIGHLIGHT.yellow(url)}: ${error}`);
        return null;
    }
}
