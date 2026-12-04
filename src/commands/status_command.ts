import { join } from "path";
import { Command } from "../command";
import { LOCAL_HOST, LocalError } from "../constants";
import { HIGHLIGHT, logger } from "../logger";
import { $ } from "../process";
import { fetchPullRequestDetails } from "../status/github";
import { Store, type Column } from "../status/store";

type RouteHandler = (params: Record<string, string>, request: Request) => Promise<unknown>;

const DEFAULT_PORT = "8079";
const STATIC_FILES = [
    "cache.js",
    "details.js",
    "favicon.svg",
    "index.html",
    "main.js",
    "style.css",
    "utils.js",
];
const STATUS_DATA_DIR = join(__dirname, "..", "..", "status_data");

/**
 * Builds the API routes. Each route is `"<METHOD> <path>"`, `:name` segments being parameters.
 *
 * @param {Store} store
 */
function getRoutes(store: Store): Record<string, RouteHandler> {
    return {
        "DELETE /api/entries/:id": ({ id }) => store.remove(id),
        "GET /api/entries": async () => store.entries,
        "GET /api/pull-requests/:owner/:name/:number": ({ owner, name, number }) =>
            fetchPullRequestDetails(`${owner}/${name}`, Number(number)),
        "GET /api/ping": async () => "pong",
        "POST /api/entries": async (_, request) => {
            const { column, query } = (await request.json()) as {
                column?: Column;
                query?: string;
            };
            if (!query?.trim()) {
                throw new LocalError("no pull request URL or branch name given");
            }
            return store.add(query.trim(), column);
        },
        "POST /api/entries/:id/read": async ({ id }, request) => {
            const { key } = (await request.json().catch(() => ({}))) as { key?: string };
            return store.markRead(id, key);
        },
        "POST /api/entries/:id/refresh": ({ id }) => store.refresh(id),
    };
}

/**
 * @param {Record<string, RouteHandler>} routes
 * @param {Request} request
 */
async function handleApiRequest(routes: Record<string, RouteHandler>, request: Request) {
    const { pathname } = new URL(request.url);
    const parts = pathname.split("/");
    for (const [route, handler] of Object.entries(routes)) {
        const [method, path] = route.split(" ");
        const routeParts = path.split("/");
        if (method !== request.method || routeParts.length !== parts.length) {
            continue;
        }
        const params: Record<string, string> = {};
        const matches = routeParts.every((part, i) => {
            if (part.startsWith(":")) {
                params[part.slice(1)] = decodeURIComponent(parts[i]);
                return true;
            }
            return part === parts[i];
        });
        if (!matches) {
            continue;
        }
        try {
            return Response.json((await handler(params, request)) ?? null);
        } catch (error) {
            if (error instanceof LocalError) {
                return Response.json({ error: error.message }, { status: 400 });
            }
            logger.error(error);
            return Response.json({ error: String(error) }, { status: 500 });
        }
    }
    return Response.json({ error: `no route for ${request.method} ${pathname}` }, { status: 404 });
}

/**
 * @param {string} url
 */
async function isServerRunning(url: string) {
    try {
        const response = await fetch(`${url}/api/ping`);
        return (await response.json()) === "pong";
    } catch {
        return false;
    }
}

Command.register({
    name: "status",
    alias: "st",
    options: [
        {
            ["noopen"]: {
                short: "o",
                standalone: true,
                help: [`Do not open the status page in the browser`],
            },
            ["port"]: {
                short: "p",
                defaultValues: [DEFAULT_PORT],
                help: [`Port of the status page server (default: ${DEFAULT_PORT})`],
            },
        },
    ],
    async handler() {
        const port = Number(this.getOptionValues("port")[0]);
        const url = `${LOCAL_HOST}:${port}`;

        if (await isServerRunning(url)) {
            logger.info(`Status server already running at ${HIGHLIGHT.yellow(url)}.`);
        } else {
            const store = new Store(join(STATUS_DATA_DIR, "subscriptions.json"));
            await store.load();
            const routes = getRoutes(store);
            Bun.serve({
                port,
                hostname: "127.0.0.1",
                // `gh` calls can take a while
                idleTimeout: 120,
                async fetch(request) {
                    const { pathname } = new URL(request.url);
                    if (pathname.startsWith("/api/")) {
                        return handleApiRequest(routes, request);
                    }
                    const fileName = pathname === "/" ? "index.html" : pathname.slice(1);
                    if (STATIC_FILES.includes(fileName)) {
                        return new Response(Bun.file(join(STATUS_DATA_DIR, fileName)));
                    }
                    return new Response("Not found", { status: 404 });
                },
            });
            logger.info(
                `Status server listening on ${HIGHLIGHT.yellow(url)} (${
                    store.entries.length
                } entries). Press Ctrl+C to stop.`
            );
        }

        if (!this.hasOption("noopen")) {
            await $`open ${url}`;
        }
    },
    help: [`Open a page tracking the status of subscribed community/enterprise pull requests`],
});
