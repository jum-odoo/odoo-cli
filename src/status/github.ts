import { execFile } from "child_process";
import { LocalError } from "../constants";
import { HIGHLIGHT, logger } from "../logger";
import { fetchMergebotStatus, fetchRunbotChecks, type MergebotStatus } from "./runbot";

export interface Check {
    description?: string;
    name: string;
    state: CheckState;
    url: string | null;
}

export interface PullRequest {
    baseRef: string;
    /** From Runbot (more up to date), or from GitHub if Runbot has none. */
    checks: Check[];
    headRef: string;
    isDraft: boolean;
    /** Date of the last message, or of the PR creation if there is none. */
    lastActivityAt: string;
    /** Null if the mergebot doesn't know the PR (yet), or if it isn't open. */
    mergebot: MergebotStatus | null;
    messages: number;
    number: number;
    /** Message count when the PR was last marked as read. */
    readMessages: number;
    repo: string;
    state: PullRequestState;
    title: string;
    updatedAt: string;
    url: string;
}

export interface PullRequestDetails {
    additions: number;
    author: string;
    /** Rendered by GitHub, which sanitizes it */
    bodyHtml: string;
    changedFiles: number;
    commits: {
        additions: number;
        body: string;
        deletions: number;
        headline: string;
        sha: string;
        url: string;
    }[];
    deletions: number;
    files: { additions: number; deletions: number; path: string }[];
    /** Comments, reviews and inline review comments, oldest first. */
    messages: {
        author: string;
        /** Rendered by GitHub, which sanitizes it */
        bodyHtml: string;
        date: string;
        kind: "comment" | "review" | "review-comment";
        path?: string;
        state?: string;
        url?: string;
    }[];
    number: number;
    repo: string;
    /** Requested reviewers ("REQUESTED") and latest review state of the others. */
    reviewers: { login: string; state: string }[];
    title: string;
    url: string;
}

/** Raw entry of `gh pr view --json statusCheckRollup`: a check run or a commit status. */
interface RawCheck {
    __typename: "CheckRun" | "StatusContext";
    conclusion?: string;
    context?: string;
    detailsUrl?: string;
    name?: string;
    state?: string;
    status?: string;
    targetUrl?: string;
}

interface RawPullRequest {
    baseRefName: string;
    comments: { createdAt: string }[];
    createdAt: string;
    headRefName: string;
    headRefOid: string;
    isDraft: boolean;
    number: number;
    reviews: { submittedAt: string }[];
    state: PullRequestState;
    statusCheckRollup: RawCheck[] | null;
    title: string;
    updatedAt: string;
    url: string;
}

export type CheckState = "failure" | "neutral" | "pending" | "success";

export type PullRequestState = "CLOSED" | "MERGED" | "OPEN";

export const FORWARD_PORT_SUFFIX = "-fw";
/** Repositories whose PRs are paired by branch name, in display order. */
export const REPOSITORIES = ["odoo/odoo", "odoo/enterprise"];

const CHECK_STATES: Record<string, CheckState> = {
    ACTION_REQUIRED: "failure",
    CANCELLED: "neutral",
    ERROR: "failure",
    EXPECTED: "pending",
    FAILURE: "failure",
    NEUTRAL: "neutral",
    PENDING: "pending",
    SKIPPED: "neutral",
    STALE: "neutral",
    SUCCESS: "success",
    TIMED_OUT: "failure",
};
/** Lists beyond 100 items (GitHub's page size) are truncated. */
const DETAILS_QUERY = `
query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      additions
      author { login }
      bodyHTML
      changedFiles
      comments(first: 100) { nodes { author { login } bodyHTML createdAt url } }
      commits(first: 100) {
        nodes { commit { additions deletions messageBody messageHeadline oid url } }
      }
      deletions
      files(first: 100) { nodes { additions deletions path } }
      latestReviews(first: 100) { nodes { author { login } state } }
      number
      reviewRequests(first: 100) {
        nodes {
          requestedReviewer {
            ... on Team { combinedSlug }
            ... on User { login }
          }
        }
      }
      reviewThreads(first: 100) {
        nodes {
          comments(first: 100) { nodes { author { login } bodyHTML createdAt path url } }
        }
      }
      reviews(first: 100) { nodes { author { login } bodyHTML state submittedAt url } }
      title
      url
    }
  }
}`;
const PR_FIELDS = [
    "baseRefName",
    "comments",
    "createdAt",
    "headRefName",
    "headRefOid",
    "isDraft",
    "number",
    "reviews",
    "state",
    "statusCheckRollup",
    "title",
    "updatedAt",
    "url",
].join(",");
/** `[owner:]branch`, as GitHub displays a PR's head. */
const RE_BRANCH = /^(?:[\w.-]+:)?(?<branch>[\w./-]+)$/;
/** Captures `<owner>/<repo>#<number>` from a "Forward-Port-Of:" line. */
const RE_FORWARD_PORT_OF = /^Forward-Port-Of: ([\w.-]+\/[\w.-]+#\d+)\s*$/gm;
const RE_PR_URL = /github\.com\/(?<repo>[\w.-]+\/[\w.-]+)\/pull\/(?<number>\d+)/;

/**
 * @param {string} repo
 * @param {number} number
 * @param {number} [readMessages] defaults to the current message count
 */
export async function fetchPullRequest(
    repo: string,
    number: number,
    readMessages?: number
): Promise<PullRequest> {
    const raw = await gh<RawPullRequest>([
        "pr",
        "view",
        String(number),
        "-R",
        repo,
        "--json",
        PR_FIELDS,
    ]);
    const isOpen = raw.state === "OPEN";
    const [runbotChecks, mergebot] = await Promise.all([
        isOpen ? fetchRunbotChecks(repo, raw.headRefOid) : [],
        isOpen ? fetchMergebotStatus(repo, number) : null,
    ]);
    const messages = raw.comments.length + raw.reviews.length;
    const dates = [
        raw.createdAt,
        ...raw.comments.map((comment) => comment.createdAt),
        ...raw.reviews.map((review) => review.submittedAt),
    ];
    return {
        baseRef: raw.baseRefName,
        checks: runbotChecks.length
            ? runbotChecks
            : (raw.statusCheckRollup || []).map(parseCheck),
        headRef: raw.headRefName,
        isDraft: raw.isDraft,
        lastActivityAt: dates.filter(Boolean).sort().at(-1)!,
        mergebot,
        messages,
        number: raw.number,
        readMessages: readMessages ?? messages,
        repo,
        state: raw.state,
        title: raw.title,
        updatedAt: raw.updatedAt,
        url: raw.url,
    };
}

/**
 * Everything shown in the details panel of a PR, fetched on demand.
 *
 * @param {string} repo
 * @param {number} number
 * @returns {Promise<PullRequestDetails>}
 */
export async function fetchPullRequestDetails(repo: string, number: number) {
    type Author = { login: string } | null;
    type Message = { author: Author; bodyHTML: string; url: string };
    const [owner, name] = repo.split("/");
    const { data } = await gh<{
        data: {
            repository: {
                pullRequest: {
                    additions: number;
                    author: Author;
                    bodyHTML: string;
                    changedFiles: number;
                    comments: { nodes: (Message & { createdAt: string })[] };
                    commits: {
                        nodes: {
                            commit: {
                                additions: number;
                                deletions: number;
                                messageBody: string;
                                messageHeadline: string;
                                oid: string;
                                url: string;
                            };
                        }[];
                    };
                    deletions: number;
                    files: { nodes: { additions: number; deletions: number; path: string }[] };
                    latestReviews: { nodes: { author: Author; state: string }[] };
                    number: number;
                    reviewRequests: {
                        nodes: {
                            requestedReviewer: { combinedSlug?: string; login?: string } | null;
                        }[];
                    };
                    reviewThreads: {
                        nodes: {
                            comments: { nodes: (Message & { createdAt: string; path: string })[] };
                        }[];
                    };
                    reviews: { nodes: (Message & { state: string; submittedAt: string })[] };
                    title: string;
                    url: string;
                };
            };
        };
    }>([
        "api",
        "graphql",
        "-f",
        `query=${DETAILS_QUERY}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-F",
        `number=${number}`,
    ]);
    const raw = data.repository.pullRequest;
    const login = (author: Author) => author?.login || "ghost";
    const messages: PullRequestDetails["messages"] = [
        ...raw.comments.nodes.map((comment) => ({
            author: login(comment.author),
            bodyHtml: comment.bodyHTML,
            date: comment.createdAt,
            kind: "comment" as const,
            url: comment.url,
        })),
        ...raw.reviews.nodes
            .filter((review) => review.bodyHTML || review.state !== "COMMENTED")
            .map((review) => ({
                author: login(review.author),
                bodyHtml: review.bodyHTML,
                date: review.submittedAt,
                kind: "review" as const,
                state: review.state,
                url: review.url,
            })),
        ...raw.reviewThreads.nodes.flatMap((thread) =>
            thread.comments.nodes.map((comment) => ({
                author: login(comment.author),
                bodyHtml: comment.bodyHTML,
                date: comment.createdAt,
                kind: "review-comment" as const,
                path: comment.path,
                url: comment.url,
            }))
        ),
    ].sort((a, b) => a.date.localeCompare(b.date));
    return {
        additions: raw.additions,
        author: login(raw.author),
        bodyHtml: raw.bodyHTML,
        changedFiles: raw.changedFiles,
        commits: raw.commits.nodes.map(({ commit }) => ({
            additions: commit.additions,
            body: commit.messageBody,
            deletions: commit.deletions,
            headline: commit.messageHeadline,
            sha: commit.oid,
            url: commit.url,
        })),
        deletions: raw.deletions,
        files: raw.files.nodes,
        messages,
        number: raw.number,
        repo,
        reviewers: [
            ...raw.reviewRequests.nodes.map(({ requestedReviewer }) => ({
                login: requestedReviewer?.login || requestedReviewer?.combinedSlug || "?",
                state: "REQUESTED",
            })),
            ...raw.latestReviews.nodes.map((review) => ({
                login: login(review.author),
                state: review.state,
            })),
        ],
        title: raw.title,
        url: raw.url,
    } satisfies PullRequestDetails;
}

/**
 * Finds the open PRs continuing the forward-port chain of a PR: all PRs of a chain carry
 * a "Forward-Port-Of: <source PR>" line in their description.
 *
 * @param {string} repo
 * @param {number} number
 * @returns {Promise<string[]>} head branches of the open forward-port PRs of the chain
 */
export async function findForwardPortBranches(repo: string, number: number) {
    const { body } = await gh<{ body: string }>([
        "pr",
        "view",
        String(number),
        "-R",
        repo,
        "--json",
        "body",
    ]);
    const sources = new Set(Array.from(body.matchAll(RE_FORWARD_PORT_OF), (m) => m[1]));
    const branches = new Set<string>();
    for (const source of sources) {
        const results = await gh<{ number: number }[]>([
            "search",
            "prs",
            `"Forward-Port-Of: ${source}"`,
            "--match",
            "body",
            "--repo",
            repo,
            "--state",
            "open",
            "--json",
            "number",
        ]);
        await Promise.all(
            results.map(async (result) => {
                const { headRefName } = await gh<{ headRefName: string }>([
                    "pr",
                    "view",
                    String(result.number),
                    "-R",
                    repo,
                    "--json",
                    "headRefName",
                ]);
                if (headRefName.endsWith(FORWARD_PORT_SUFFIX)) {
                    branches.add(headRefName);
                }
            })
        );
    }
    return [...branches];
}

/**
 * @param {string} branch
 * @param {string[]} [repos]
 * @returns {Promise<Map<string, number>>} latest PR number of each repository for `branch`
 */
export async function findPullRequestNumbers(branch: string, repos = REPOSITORIES) {
    const numbers = new Map<string, number>();
    await Promise.all(
        repos.map(async (repo) => {
            const [pr] = await gh<{ number: number }[]>([
                "pr",
                "list",
                "-R",
                repo,
                "--head",
                branch,
                "--state",
                "all",
                "--json",
                "number",
                "--limit",
                "1",
            ]);
            if (pr) {
                numbers.set(repo, pr.number);
            }
        })
    );
    return numbers;
}

/**
 * Runs a `gh` command (without a shell) and parses its JSON output.
 *
 * @template T
 * @param {string[]} args
 * @returns {Promise<T>}
 */
function gh<T>(args: string[]): Promise<T> {
    logger.debug(`${HIGHLIGHT.magenta`<gh>`} ${HIGHLIGHT.cyan(args.join(" "))}`);
    return new Promise((resolve, reject) => {
        execFile("gh", args, { maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
            if (error) {
                reject(new LocalError(stderr.trim() || error.message));
            } else {
                resolve(JSON.parse(stdout));
            }
        });
    });
}

function parseCheck(raw: RawCheck): Check {
    if (raw.__typename === "CheckRun") {
        const done = raw.status === "COMPLETED";
        return {
            name: raw.name || "?",
            state: done ? CHECK_STATES[raw.conclusion!] || "neutral" : "pending",
            url: raw.detailsUrl || null,
        };
    }
    return {
        name: raw.context || "?",
        state: CHECK_STATES[raw.state!] || "neutral",
        url: raw.targetUrl || null,
    };
}

/**
 * Resolves user input (a PR URL or a `[owner:]branch` name) to a branch name.
 *
 * @param {string} query
 */
export async function resolveBranch(query: string) {
    const urlMatch = query.match(RE_PR_URL);
    if (urlMatch?.groups) {
        const { repo, number } = urlMatch.groups;
        if (!REPOSITORIES.includes(repo)) {
            throw new LocalError(`unsupported repository "${repo}"`);
        }
        const { headRefName } = await gh<{ headRefName: string }>([
            "pr",
            "view",
            number,
            "-R",
            repo,
            "--json",
            "headRefName",
        ]);
        return headRefName;
    }
    const branchMatch = query.trim().match(RE_BRANCH);
    if (!branchMatch?.groups) {
        throw new LocalError(`"${query}" is neither a pull request URL nor a branch name`);
    }
    return branchMatch.groups.branch;
}
