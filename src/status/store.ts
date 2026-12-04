import { readFile, writeFile } from "fs/promises";
import { LocalError } from "../constants";
import {
    fetchPullRequest,
    findPullRequestNumbers,
    REPOSITORIES,
    resolveBranch,
    type PullRequest,
} from "./github";
import { fetchMergebotPage, fetchRunbotBundle, type RunbotBundle } from "./runbot";

/**
 * A forward-port chain: one version per target branch, each having the PRs of a same branch
 * name across `REPOSITORIES`. A PR that isn't forward-ported has a single version.
 */
export interface Entry {
    addedAt: string;
    /** Head branch of the first version: the one the chain started from. */
    branch: string;
    column: Column;
    /** Whether the chain is over (see `isDone`): it is no longer refreshed. */
    done: boolean;
    /** Set when the last refresh failed; cleared on the next successful one. */
    error?: string;
    id: string;
    refreshedAt: string;
    /** Oldest target first. */
    versions: Version[];
}

export interface RefreshResult {
    /** Null if the entry was merged into another one while being refreshed. */
    entry: Entry | null;
    /** Ids of the entries merged into this one: they are part of its chain. */
    removed: string[];
}

export interface Version {
    /** Head branch of its PRs; empty if not forward-ported yet. */
    branch: string;
    /** Sorted by `REPOSITORIES` order; empty if not forward-ported yet. */
    pullRequests: PullRequest[];
    /** Runbot bundle of the branch, shared by all its PRs; null if Runbot has none. */
    runbot: RunbotBundle | null;
    target: string;
}

/** Entry as saved before forward-port chains, migrated on load. */
interface LegacyEntry extends Omit<Entry, "done" | "versions"> {
    pullRequests: PullRequest[];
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
        if (this._findEntriesOf(branch)) {
            throw new LocalError(`branch "${branch}" is already in the list`);
        }
        const numbers = await findPullRequestNumbers(branch);
        if (!numbers.size) {
            throw new LocalError(`no pull request found for branch "${branch}"`);
        }
        const { fromMergebot, versions } = await fetchVersions([...numbers][0], []);
        const existing = this._findEntriesOf(versions);
        if (existing) {
            throw new LocalError(
                `its forward-port chain is already in the list (branch "${existing.branch}")`
            );
        }
        const now = new Date().toISOString();
        const entry: Entry = {
            addedAt: now,
            branch: getBranch(versions),
            column,
            done: fromMergebot && isDone(versions),
            id: crypto.randomUUID(),
            refreshedAt: now,
            versions,
        };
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
        this.entries = this.entries.map(migrateEntry);
        for (const entry of this.entries) {
            if (!COLUMNS.includes(entry.column)) {
                entry.column = COLUMNS[0];
            }
        }
    }

    /**
     * @param {string} id
     * @param {string} [key] of the PR to mark as read (see `getKey`), defaults to all of them
     */
    async markRead(id: string, key?: string) {
        const entry = this.get(id);
        for (const pr of getPullRequests(entry.versions)) {
            if (!key || getKey(pr) === key) {
                pr.readMessages = pr.messages;
            }
        }
        await this.save();
        return entry;
    }

    /**
     * Re-fetches the forward-port chain of an entry, and its open PRs. Entries holding PRs of
     * the chain (e.g. forward ports added on their own) are merged into it. Done entries are
     * frozen: they are never fetched again.
     *
     * @param {string} id
     * @returns {Promise<RefreshResult>}
     */
    async refresh(id: string): Promise<RefreshResult> {
        const entry = this.get(id);
        if (entry.done) {
            return { entry, removed: [] };
        }
        let removed: Entry[] = [];
        try {
            const seed = getSeed(entry);
            const { fromMergebot, versions } = await fetchVersions(
                [seed.repo, seed.number],
                entry.versions,
                (keys) => {
                    removed = this.entries.filter(
                        (other) =>
                            other !== entry &&
                            getPullRequests(other.versions).some((pr) => keys.has(getKey(pr)))
                    );
                    return [entry, ...removed].flatMap((e) => getPullRequests(e.versions));
                }
            );
            // Merged into another entry refreshed meanwhile
            if (!this.entries.includes(entry)) {
                return { entry: null, removed: [] };
            }
            // Some may have been removed meanwhile
            removed = removed.filter((other) => this.entries.includes(other));
            this.entries = this.entries.filter((other) => !removed.includes(other));
            entry.versions = versions;
            entry.branch = getBranch(versions);
            entry.done = fromMergebot && isDone(versions);
            delete entry.error;
        } catch (error) {
            removed = [];
            entry.error = error instanceof Error ? error.message : String(error);
        }
        entry.refreshedAt = new Date().toISOString();
        await this.save();
        return { entry, removed: removed.map((other) => other.id) };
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
     * @param {string | Version[]} branchOrVersions
     * @returns {Entry | undefined} the first entry having the branch, or one of the PRs
     */
    private _findEntriesOf(branchOrVersions: string | Version[]) {
        if (typeof branchOrVersions === "string") {
            return this.entries.find((entry) =>
                entry.versions.some((version) => version.branch === branchOrVersions)
            );
        }
        const keys = new Set(getPullRequests(branchOrVersions).map(getKey));
        return this.entries.find((entry) =>
            getPullRequests(entry.versions).some((pr) => keys.has(getKey(pr)))
        );
    }
}

/**
 * Fetches the versions of the forward-port chain of a PR from its mergebot page. PRs already
 * known and closed aren't fetched again, nor are Runbot bundles of closed versions. Falls back
 * to refreshing the known versions if the mergebot has no chain for the PR.
 *
 * @param {[string, number]} seed repository and number of a PR of the chain
 * @param {Version[]} knownVersions
 * @param {(keys: Set<string>) => PullRequest[]} [getKnownPullRequests] returns the known PRs
 *  of the chain, given the keys (see `getKey`) of its PRs; defaults to those of `knownVersions`
 * @returns {Promise<{ fromMergebot: boolean, versions: Version[] }>} `fromMergebot` is false
 *  if the versions are the known ones (merged PRs are then only known as closed)
 */
async function fetchVersions(
    [repo, number]: [string, number],
    knownVersions: Version[],
    getKnownPullRequests?: (keys: Set<string>) => PullRequest[]
) {
    const page = await fetchMergebotPage(repo, number);
    const chain = page?.chain.length
        ? page.chain
        : knownVersions.length
          ? knownVersions.map(({ pullRequests, target }) => ({
                pullRequests: pullRequests.map((pr) => ({ ...pr, merged: false })),
                target,
            }))
          : [{ pullRequests: [{ merged: false, number, repo }], target: "" }];
    const keys = new Set(chain.flatMap((version) => version.pullRequests.map(getKey)));
    const knownPullRequests = new Map(
        (getKnownPullRequests?.(keys) ?? getPullRequests(knownVersions)).map((pr) => [
            getKey(pr),
            pr,
        ])
    );
    const knownBundles = new Map(knownVersions.map((version) => [version.branch, version.runbot]));
    const isNewEntry = !knownVersions.length;

    /**
     * GitHub only knows Odoo PRs as closed, the mergebot closing them once merged.
     *
     * @param {{ merged: boolean, number: number, repo: string }} ref
     */
    const getPullRequest = async (ref: { merged: boolean; number: number; repo: string }) => {
        const known = knownPullRequests.get(getKey(ref));
        const pr =
            known && known.state !== "OPEN" ? known : await fetchGitHubPullRequest(ref, known);
        return ref.merged && pr.state !== "MERGED" ? { ...pr, state: "MERGED" as const } : pr;
    };
    /**
     * @param {{ number: number, repo: string }} ref
     * @param {PullRequest} [known]
     */
    const fetchGitHubPullRequest = async (
        ref: { number: number; repo: string },
        known?: PullRequest
    ) => {
        const pr = await fetchPullRequest(ref.repo, ref.number, {
            mergebot: ref.repo === repo && ref.number === number ? page?.status : undefined,
            readMessages: known?.readMessages,
        });
        // Open PRs new to a known entry have only unread messages
        if (!known && !isNewEntry && pr.state === "OPEN") {
            pr.readMessages = 0;
        }
        return pr;
    };

    const versions = await Promise.all(
        chain.map(async ({ pullRequests: refs, target }): Promise<Version> => {
            const pullRequests = await Promise.all(refs.map(getPullRequest));
            const versionBranch = pullRequests[0]?.headRef ?? "";
            // Counterparts unknown to the mergebot (e.g. if it can't be reached)
            const missingRepos = REPOSITORIES.filter(
                (repo) => !pullRequests.some((pr) => pr.repo === repo)
            );
            if (pullRequests.some((pr) => pr.state === "OPEN") && missingRepos.length) {
                const numbers = await findPullRequestNumbers(versionBranch, missingRepos);
                for (const [repo, number] of numbers) {
                    pullRequests.push(await getPullRequest({ merged: false, number, repo }));
                }
            }
            pullRequests.sort(
                (a, b) => REPOSITORIES.indexOf(a.repo) - REPOSITORIES.indexOf(b.repo)
            );
            const closed = pullRequests.every((pr) => pr.state !== "OPEN");
            return {
                branch: versionBranch,
                pullRequests,
                runbot:
                    !versionBranch || (closed && knownBundles.has(versionBranch))
                        ? (knownBundles.get(versionBranch) ?? null)
                        : await fetchRunbotBundle(versionBranch),
                target: target || pullRequests[0]?.baseRef || "",
            };
        })
    );
    return { fromMergebot: Boolean(page?.chain.length), versions };
}

/**
 * @param {Version[]} versions
 */
function getBranch(versions: Version[]) {
    return versions.find((version) => version.branch)?.branch ?? "";
}

/**
 * @param {{ number: number, repo: string }} pr
 */
function getKey(pr: { number: number; repo: string }) {
    return `${pr.repo}#${pr.number}`;
}

/**
 * @param {Version[]} versions
 */
function getPullRequests(versions: Version[]) {
    return versions.flatMap((version) => version.pullRequests);
}

/**
 * PR whose mergebot page is used to fetch the chain: the latest open one if any (as it has
 * the most chances to be up to date), else the latest one.
 *
 * @param {Entry} entry
 */
function getSeed(entry: Entry) {
    const pullRequests = getPullRequests(entry.versions);
    return pullRequests.findLast((pr) => pr.state === "OPEN") ?? pullRequests.at(-1)!;
}

/**
 * A chain is over once all its PRs are closed or merged, and its last one either targets
 * master or was closed: it won't be forward-ported any further. A chain merged before master
 * (e.g. limited by `fw=`) is never over, since the mergebot doesn't tell; refreshing it only
 * costs a mergebot page.
 *
 * @param {Version[]} versions
 */
export function isDone(versions: Version[]) {
    const pullRequests = getPullRequests(versions);
    const last = versions.findLast((version) => version.pullRequests.length);
    return (
        pullRequests.every((pr) => pr.state !== "OPEN") &&
        Boolean(
            last &&
                (last.target === "master" ||
                    last.pullRequests.every((pr) => pr.state === "CLOSED"))
        )
    );
}

/**
 * @param {Entry | LegacyEntry} entry
 * @returns {Entry}
 */
function migrateEntry(entry: Entry | LegacyEntry) {
    if ("versions" in entry) {
        return entry;
    }
    const { pullRequests, runbot, ...rest } = entry;
    const versions: Version[] = [
        {
            branch: entry.branch,
            pullRequests,
            runbot: runbot ?? null,
            target: pullRequests[0]?.baseRef ?? "",
        },
    ];
    // Refreshed once, for merged PRs to be told apart from closed ones
    return { ...rest, done: false, versions };
}
