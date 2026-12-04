import { existsSync } from "fs";
import { homedir } from "os";
import { join, sep } from "path";
import { cwd } from "process";

const CWD = cwd();
const PUNCTUATION = new Set(".!?");
let debug = false;

export function isDebug() {
    return debug;
}

export function setDebug() {
    debug = true;
}

export class LocalError extends Error {
    constructor(message?: string, options?: ErrorOptions) {
        if (message) {
            message = message[0].toUpperCase() + message.slice(1);
            if (!PUNCTUATION.has(message.at(-1)!)) {
                message += ".";
            }
        }
        super(message, options);
    }
}

export const LOCAL_HOST = "http://127.0.0.1";
export const LOCALE = Intl.DateTimeFormat().resolvedOptions().locale;


export const RE_FULL_MATCH = /^--(?<name>[\w-]+)/;
export const RE_ODOO_VERSION = /(?:saas[~-])?(?<number>\d+\.\d)/;
export const RE_NON_ALPHANUM = /\W/g;
export const RE_SHORT_MATCH = /^-(?<names>[\w-]+)/;
export const RE_VALID_MODULE_NAME = /^[a-z][\w-]*$/;

// Special strings
export const DEBUG_KEYWORD = "debug";
export const EXECUTABLE_NAME = "odoo";
export const HELP_KEYWORD = "help";
export const START_COMMAND = "server";
export const VERSION_KEYWORD = "version";

export const ROOT_PATH = join(homedir(), "odoo");

// Workspace layout (see AGENTS.md), shared with goo: `ROOT_PATH/<workspace>/<repo>`, where a
// workspace is a version (`master`, `18.0`, `saas-19.4`, ...) or any task directory holding
// matching community/enterprise worktrees. The bare repos themselves live in
// `ROOT_PATH/.repos/<repo>` (a `.bare` dir plus a `.git` pointer) and hold no checkout.
export const REPOS_PATH = join(ROOT_PATH, ".repos");

/** The workspace directory the CWD is in, i.e. the first directory below `ROOT_PATH` holding a
 * `community` checkout; `master` when the CWD is outside any of them. */
function resolveWorkspacePath() {
    const rootPrefix = ROOT_PATH + sep;
    if (CWD.startsWith(rootPrefix)) {
        const [workspaceDir] = CWD.slice(rootPrefix.length).split(sep).filter(Boolean);
        if (
            workspaceDir &&
            !workspaceDir.startsWith(".") &&
            existsSync(join(ROOT_PATH, workspaceDir, "community", ".git"))
        ) {
            return join(ROOT_PATH, workspaceDir);
        }
    }
    return join(ROOT_PATH, "master");
}

// Holds this workspace's `odoo.conf` and the node packages of its JS tooling, shared by its
// community and enterprise checkouts.
export const WORKSPACE_PATH = resolveWorkspacePath();
export const COMMUNITY_PATH = join(WORKSPACE_PATH, "community");
export const ENTERPRISE_PATH = join(WORKSPACE_PATH, "enterprise");

export const ADDON_PATHS = {
    ["community"]: join(COMMUNITY_PATH, "addons"),
    ["design-themes"]: join(ROOT_PATH, "design-themes"),
    ["enterprise"]: ENTERPRISE_PATH,
};
export const BIN_PATH = join(COMMUNITY_PATH, "odoo-bin");
export const SRC_PATH = join("static", "src");

// Per-workspace odoo-bin configuration file, at the workspace root next to its checkouts (where
// goo writes it too). Holds the defaults `odoo-cli` used to hardcode (database, addons-path, dev,
// http-port), so odoo-bin picks them up on its own via `-c` and the CLI no longer needs to forward
// them as separate flags.
export const CONFIG_FILE_NAME = "odoo.conf";
export const CONFIG_PATH = join(WORKSPACE_PATH, CONFIG_FILE_NAME);
export const DEFAULT_HTTP_PORT = "8069";

export const MANIFEST_FILE_NAME = "__manifest__.py";
export const ADDON_PACKS: Record<string, string[]> = {
    default: ["crm", "planning", "project", "website"],
    livechat: ["im_livechat"],
    accounting: ["account_accountant"],
};
