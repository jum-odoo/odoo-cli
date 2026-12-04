import { existsSync } from "fs";
import { cp, rm } from "fs/promises";
import { join } from "path";
import { Command } from "../command";
import { ADDON_PATHS, COMMUNITY_PATH, ENTERPRISE_PATH, WORKSPACE_PATH } from "../constants";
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

// `rootPath` is a checkout (community or enterprise) of the current workspace. `installPath` is the
// workspace directory itself (`WORKSPACE_PATH`), shared by both checkouts.
//
// Only the actual node packages (node_modules, package.json, lock file) live at `installPath`:
// bun/npm/ESLint's plugin & config resolution all walk up parent directories to find them, so a
// single shared copy is enough and avoids the duplicate-`node_modules` plugin-resolution conflict
// a per-checkout install causes (two physically different copies of the same plugin). Being per
// workspace, it always matches that workspace's own tooling templates.
//
// Everything else stays at `rootPath` because it does NOT resolve by walking up: the ignore file
// is only ever read relative to ESLint's own CWD/config, never inherited from a parent directory; and git's
// `core.hooksPath` is resolved against each worktree's own top-level directory, so `.hooks` must
// physically exist in every worktree for commits made there to run it. The ESLint config itself
// is kept alongside the ignore file for consistency.
// Per-checkout cleanup only — leaves the shared node packages at `installPath` untouched, so a
// `reload` (which tears down and rebuilds the per-checkout config after the templates change)
// never forces a reinstall of packages that haven't changed.
async function _disableWorktree(rootPath: string) {
    // Disable git hooks
    await $`cd ${rootPath} && git config --unset core.hooksPath &2> /dev/null`;

    await Promise.all([
        remove(join(rootPath, ".eslintignore")),
        remove(join(rootPath, ".eslintrc.json")),
        remove(join(rootPath, ".eslint-ignore")),
        remove(join(rootPath, "eslint.config.cjs")),
        remove(join(rootPath, HOOKS_FOLDER), { recursive: true }),
    ]);
}

// Tears down the shared node packages themselves — only meant for a full opt-out (`disable`), not
// for `reload`.
async function _disableShared(installPath: string) {
    await Promise.all([
        remove(join(installPath, "package.json")),
        remove(join(installPath, jsLockFile)),
        remove(join(installPath, "node_modules"), { recursive: true }),
    ]);
}

// Versions whose templates ship a flat config (ESLint >= 9) read it from `eslint.config.cjs`, with
// the ignore patterns in `.eslint-ignore` (as Odoo's own `enable.sh` does); older ones use the
// legacy `.eslintrc.json` + `.eslintignore` pair.
function eslintConfigFiles() {
    return existsSync(join(TOOLING_PATH, "_eslint.config.cjs"))
        ? { "_eslint.config.cjs": "eslint.config.cjs", _eslintignore: ".eslint-ignore" }
        : { "_eslintrc.json": ".eslintrc.json", _eslintignore: ".eslintignore" };
}

async function _enableWorktree(rootPath: string) {
    await Promise.all([
        ...Object.entries(eslintConfigFiles()).map(([template, target]) =>
            copy(join(TOOLING_PATH, template), join(rootPath, target))
        ),
        ensureDirectory(join(rootPath, HOOKS_FOLDER)).then(() =>
            copy(HOOKS_PATH, join(rootPath, HOOKS_FOLDER), { recursive: true })
        ),
    ]);

    // Setup git hooks
    await $`cd ${rootPath} && git config core.hooksPath ${HOOKS_FOLDER} &2>/dev/null`;
}

// Installs dependencies once for the whole workspace. The lock file is left in place afterwards
// (not just the `node_modules` it produces) so a later `enable`/`reload` reuses it instead of
// re-resolving/re-installing from scratch.
async function _enableShared(installPath: string) {
    await copy(join(TOOLING_PATH, "_package.json"), join(installPath, "package.json"));
    await $`cd ${installPath} && ${jsRuntime} install`;
}

async function _enable(installPath: string, ...rootPaths: string[]) {
    await Promise.all([...rootPaths.map(_enableWorktree), _enableShared(installPath)]);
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
                    _disableWorktree(COMMUNITY_PATH),
                    _disableWorktree(ENTERPRISE_PATH),
                    _disableShared(WORKSPACE_PATH),
                ]);
                logger.info("Tooling disabled.");
                break;
            }
            case "enable": {
                await _enable(WORKSPACE_PATH, COMMUNITY_PATH, ENTERPRISE_PATH);
                logger.info("Tooling enabled.");
                break;
            }
            default: {
                // Only the per-checkout config is torn down and rebuilt here — the shared node
                // packages of the workspace are left alone (see `_disableWorktree`), so a reload
                // doesn't force a reinstall of packages that haven't changed.
                await Promise.all([_disableWorktree(COMMUNITY_PATH), _disableWorktree(ENTERPRISE_PATH)]);
                await _enable(WORKSPACE_PATH, COMMUNITY_PATH, ENTERPRISE_PATH);
                logger.info("Tooling reloaded.");
                break;
            }
        }
    },
    help: ["Toggle JavaScript tooling."],
});
