import { readFile, writeFile } from "fs/promises";
import { LocalError } from "../constants";
import {
    fetchPullRequest,
    findForwardPortBranches,
    findPullRequestNumbers,
    FORWARD_PORT_SUFFIX,
    REPOSITORIES,
    resolveBranch,
    type PullRequest,
} from "./github";
import { fetchRunbotBundle, type RunbotBundle } from "./runbot";

/** A set of PRs sharing the same branch name, across `REPOSITORIES`. */
export interface Entry {
    addedAt: string;
    branch: string;
    column: Column;
    /** Set when the last refresh failed; cleared on the next successful one. */
    error?: string;
    id: string;
    /** Sorted by `REPOSITORIES` order. */
    pullRequests: PullRequest[];
    refreshedAt: string;
    /** Runbot bundle of the branch, shared by all its PRs; null if Runbot has none. */
    runbot?: RunbotBundle | null;
}

export type Column = (typeof COLUMNS)[number];

/** Board columns of open entries; the first one is the default. */
export const COLUMNS = ["mine", "review"] as const;

/**
 * Subscribed PRs, persisted as a JSON file. Every mutation is written immediately.
 */
export class Store {
    entries: Entry[] = [];
    path: string;
    /** Serializes writes so that concurrent requests can't interleave them. */
    private _writing: Promise<void> = Promise.resolve();

    constructor(path: string) {
        this.path = path;
    }

    /**
     * @param {string} query PR URL or branch name
     * @param {Column} [column]
     */
    async add(query: string, column: Column = COLUMNS[0]) {
        if (!COLUMNS.includes(column)) {
            throw new LocalError(`unknown column "${column}"`);
        }
        const branch = await resolveBranch(query);
        if (this.entries.some((entry) => entry.branch === branch)) {
            throw new LocalError(`branch "${branch}" is already in the list`);
        }
        const numbers = await findPullRequestNumbers(branch);
        if (!numbers.size) {
            throw new LocalError(`no pull request found for branch "${branch}"`);
        }
        const now = new Date().toISOString();
        const [pullRequests, runbot] = await Promise.all([
            Promise.all([...numbers].map(([repo, number]) => fetchPullRequest(repo, number))),
            fetchRunbotBundle(branch),
        ]);
        const entry: Entry = {
            addedAt: now,
            branch,
            column,
            id: crypto.randomUUID(),
            pullRequests,
            refreshedAt: now,
            runbot,
        };
        sortPullRequests(entry);
        this.entries.push(entry);
        await this.save();
        return entry;
    }

    /**
     * @param {string} id
     */
    get(id: string) {
        const entry = this.entries.find((entry) => entry.id === id);
        if (!entry) {
            throw new LocalError(`unknown entry "${id}"`);
        }
        return entry;
    }

    async load() {
        try {
            this.entries = JSON.parse(await readFile(this.path, "utf-8"));
        } catch {
            this.entries = [];
        }
        for (const entry of this.entries) {
            if (!COLUMNS.includes(entry.column)) {
                entry.column = COLUMNS[0];
            }
        }
    }

    /**
     * @param {string} id
     */
    async markRead(id: string) {
        const entry = this.get(id);
        for (const pr of entry.pullRequests) {
            pr.readMessages = pr.messages;
        }
        await this.save();
        return entry;
    }

    /**
     * Re-fetches the open PRs of an entry, and looks for a counterpart PR opened since then.
     * Closed entries are frozen: they are never fetched again. A forward port getting closed
     * brings in the next PRs of its chain, in the same column.
     *
     * @param {string} id
     * @returns {Promise<Entry[]>} the refreshed entry, followed by the entries it brought in
     */
    async refresh(id: string) {
        const entry = this.get(id);
        if (isClosed(entry)) {
            return [entry];
        }
        try {
            const missingRepos = REPOSITORIES.filter(
                (repo) => !entry.pullRequests.some((pr) => pr.repo === repo)
            );
            const [pullRequests, newNumbers, runbot] = await Promise.all([
                Promise.all(
                    entry.pullRequests.map((pr) =>
                        pr.state === "OPEN"
                            ? fetchPullRequest(pr.repo, pr.number, pr.readMessages)
                            : pr
                    )
                ),
                missingRepos.length
                    ? findPullRequestNumbers(entry.branch, missingRepos)
                    : new Map<string, number>(),
                fetchRunbotBundle(entry.branch),
            ]);
            for (const [repo, number] of newNumbers) {
                pullRequests.push(await fetchPullRequest(repo, number, 0));
            }
            entry.pullRequests = pullRequests;
            entry.runbot = runbot;
            sortPullRequests(entry);
            delete entry.error;
        } catch (error) {
            entry.error = error instanceof Error ? error.message : String(error);
        }
        entry.refreshedAt = new Date().toISOString();
        await this.save();
        const result = [entry];
        if (isClosed(entry) && entry.branch.endsWith(FORWARD_PORT_SUFFIX)) {
            result.push(...(await this._addForwardPorts(entry)));
        }
        return result;
    }

    /**
     * @param {string} id
     */
    async remove(id: string) {
        this.entries = this.entries.filter((entry) => entry.id !== id);
        await this.save();
    }

    save() {
        const content = JSON.stringify(this.entries, null, 4);
        this._writing = this._writing.then(() => writeFile(this.path, content, "utf-8"));
        return this._writing;
    }

    /**
     * @param {Entry} entry
     */
    private async _addForwardPorts(entry: Entry) {
        const added: Entry[] = [];
        try {
            const branchLists = await Promise.all(
                entry.pullRequests.map((pr) => findForwardPortBranches(pr.repo, pr.number))
            );
            for (const branch of new Set(branchLists.flat())) {
                if (!this.entries.some((other) => other.branch === branch)) {
                    added.push(await this.add(branch, entry.column));
                }
            }
        } catch (error) {
            entry.error = `forward ports: ${error instanceof Error ? error.message : error}`;
            await this.save();
        }
        return added;
    }
}

/**
 * @param {Entry} entry
 */
export function isClosed(entry: Entry) {
    return entry.pullRequests.every((pr) => pr.state !== "OPEN");
}

function sortPullRequests(entry: Entry) {
    entry.pullRequests.sort(
        (a, b) => REPOSITORIES.indexOf(a.repo) - REPOSITORIES.indexOf(b.repo)
    );
}
