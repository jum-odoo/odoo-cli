import { cp, rm } from "fs/promises";
import { join } from "path";
import { Command } from "../command";
import {
    ADDON_PATHS,
    COMMUNITY_PATH,
    COMMUNITY_ROOT_PATH,
    ENTERPRISE_PATH,
    ENTERPRISE_ROOT_PATH,
} from "../constants";
import { HIGHLIGHT, logger } from "../logger";
import { $ } from "../process";
import { ensureDirectory } from "../utils";

const { brightGreen, brightYellow } = HIGHLIGHT;

function catchMissingFile<T extends (...args: any[]) => PromiseLike<any>>(fn: T) {
    return async function (...args: Parameters<T>) {
        try {
            await fn(...args);
        } catch (err: any) {
            // Ignore "file missing" errors
            if (err?.code !== "ENOENT") {
                throw err;
            }
        }
    };
}

// `rootPath` is the current (possibly version-worktree) directory. `installPath` is the true repo
// checkout root, shared by every worktree of that repo.
//
// Only the actual node packages (node_modules, package.json, lock file) move to `installPath`:
// bun/npm/ESLint's plugin & config resolution all walk up parent directories to find them, so a
// single shared copy is enough and avoids the duplicate-`node_modules` plugin-resolution conflict
// a per-worktree install causes (two physically different copies of the same plugin).
//
// Everything else stays at `rootPath` because it does NOT resolve by walking up: `.eslintignore`
// is only ever read from ESLint's own CWD, never inherited from a parent directory; and git's
// `core.hooksPath` is resolved against each worktree's own top-level directory, so `.hooks` must
// physically exist in every worktree for commits made there to run it. `.eslintrc.json` would
// technically cascade fine from a single shared copy, but is kept alongside the other config for
// consistency.
// Per-worktree cleanup only — leaves the shared node packages at `installPath` untouched, so a
// `reload` (which tears down and rebuilds the per-worktree config when switching worktrees, or
// after the templates change) never forces a reinstall of packages that haven't changed.
async function _disableWorktree(rootPath: string) {
    // Disable git hooks
    await $`cd ${rootPath} && git config --unset core.hooksPath &2> /dev/null`;

    await Promise.all([
        remove(join(rootPath, ".eslintignore")),
        remove(join(rootPath, ".eslintrc.json")),
        remove(join(rootPath, HOOKS_FOLDER), { recursive: true }),
    ]);
}

// Tears down the shared node packages themselves — only meant for a full opt-out (`disable`), not
// for `reload`, since every worktree of a repo shares this same install.
async function _disableShared(installPath: string) {
    await Promise.all([
        remove(join(installPath, "package.json")),
        remove(join(installPath, jsLockFile)),
        remove(join(installPath, "node_modules"), { recursive: true }),
    ]);
}

async function _disable(rootPath: string, installPath: string) {
    await Promise.all([_disableWorktree(rootPath), _disableShared(installPath)]);
}

async function _enable(rootPath: string, installPath: string) {
    await Promise.all([
        // Per-worktree config
        copy(join(TOOLING_PATH, "_eslintignore"), join(rootPath, ".eslintignore")),
        copy(join(TOOLING_PATH, "_eslintrc.json"), join(rootPath, ".eslintrc.json")),
        ensureDirectory(join(rootPath, HOOKS_FOLDER)).then(() =>
            copy(HOOKS_PATH, join(rootPath, HOOKS_FOLDER), { recursive: true })
        ),
        // Shared node package manifest
        copy(join(TOOLING_PATH, "_package.json"), join(installPath, "package.json")),
    ]);

    // Setup git hooks
    await $`cd ${rootPath} && git config core.hooksPath ${HOOKS_FOLDER} &2>/dev/null`;

    // Install dependencies once, shared by every worktree. The lock file is left in place
    // afterwards (not just the `node_modules` it produces) so a later `enable`/`reload` from
    // another worktree reuses it instead of re-resolving/re-installing from scratch.
    await $`cd ${installPath} && ${jsRuntime} install`;
}

const copy = catchMissingFile(cp);
const remove = catchMissingFile(rm);

const TOOLING_PATH = join(ADDON_PATHS.community, "web", "tooling");
const HOOKS_PATH = join(__dirname, "..", "..", "hooks");
const HOOKS_FOLDER = ".hooks";

let jsRuntime = "bun";
let jsLockFile = "bun.lock";

Command.register({
    name: "tooling",
    options: [
        {
            action: {
                required: true,
                help: [
                    "Action to perform:",
                    [
                        `• ${brightYellow`enable`}: enable the tooling on all directories;`,
                        `• ${brightYellow`disable`}: disable the tooling from all directories;`,
                        `• ${brightYellow`reload`}: disable then re-enable tooling on all directories.`,
                    ],
                ],
            },
            manager: {
                defaultValues: ["bun"],
                help: [
                    `JavaScript package manager: either ${brightGreen`bun`} or ${brightGreen`npm`}`,
                ],
            },
        },
    ],
    parameters: {
        name: "action",
        optionName: "action",
    },
    async handler() {
        const action = this.getOptionValues("action").join(" ");
        switch (this.getOptionValues("manager")[0]) {
            case "bun": {
                jsRuntime = "bun";
                jsLockFile = "bun.lock";
                break;
            }
            case "npm": {
                jsRuntime = "npm";
                jsLockFile = "package.json";
                break;
            }
        }
        switch (action) {
            case "disable": {
                await Promise.all([
                    _disable(COMMUNITY_PATH, COMMUNITY_ROOT_PATH),
                    _disable(ENTERPRISE_PATH, ENTERPRISE_ROOT_PATH),
                ]);
                logger.info("Tooling disabled.");
                break;
            }
            case "enable": {
                await Promise.all([
                    _enable(COMMUNITY_PATH, COMMUNITY_ROOT_PATH),
                    _enable(ENTERPRISE_PATH, ENTERPRISE_ROOT_PATH),
                ]);
                logger.info("Tooling enabled.");
                break;
            }
            default: {
                // Only the per-worktree config is torn down and rebuilt here — the shared node
                // packages at the install root are left alone (see `_disableWorktree`), so
                // reloading tooling in a different worktree of the same repo doesn't force a
                // reinstall of packages that haven't changed.
                await Promise.all([_disableWorktree(COMMUNITY_PATH), _disableWorktree(ENTERPRISE_PATH)]);
                await Promise.all([
                    _enable(COMMUNITY_PATH, COMMUNITY_ROOT_PATH),
                    _enable(ENTERPRISE_PATH, ENTERPRISE_ROOT_PATH),
                ]);
                logger.info("Tooling reloaded.");
                break;
            }
        }
    },
    help: ["Toggle JavaScript tooling."],
});
