/**
 * Generic helpers shared by the page modules.
 */

export const CHECK_ICONS = { failure: "✗", neutral: "–", pending: "●", success: "✓" };
export const REPO_LABELS = { "odoo/enterprise": "ENT", "odoo/odoo": "COM" };

/** @type {[Intl.RelativeTimeFormatUnit, number][]} unit sizes in seconds, largest first */
const RELATIVE_TIME_UNITS = [
    ["year", 365 * 86400],
    ["month", 30 * 86400],
    ["week", 7 * 86400],
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
    ["second", 1],
];

/**
 * @param {string} method
 * @param {string} path
 * @param {unknown} [body]
 */
export async function api(method, path, body) {
    const response = await fetch(`/api${path}`, {
        method,
        headers: body ? { "Content-Type": "application/json" } : {},
        body: body ? JSON.stringify(body) : undefined,
    });
    const result = await response.json();
    if (!response.ok) {
        throw new Error(result?.error || response.statusText);
    }
    return result;
}

/**
 * Identifies a PR across repositories, e.g. "odoo/odoo#123456".
 *
 * @param {{ number: number, repo: string }} pr
 */
export function getKey(pr) {
    return `${pr.repo}#${pr.number}`;
}

/**
 * @param {Date} date
 */
export function formatRelativeDate(date) {
    const seconds = (date.getTime() - Date.now()) / 1000;
    for (const [unit, size] of RELATIVE_TIME_UNITS) {
        if (Math.abs(seconds) >= size || unit === "second") {
            return relativeTimeFormat.format(Math.round(seconds / size), unit);
        }
    }
}

/**
 * Creates a DOM element. Attributes and children are set through the DOM API, never parsed as
 * HTML, so any value (e.g. a PR title) is rendered as plain text.
 *
 * @param {string} tagName
 * @param {Record<string, unknown>} [attributes] `false`/`null`/`undefined` values are omitted
 * @param {...(Node | string | number | false | null | undefined)} children
 */
export function h(tagName, attributes = {}, ...children) {
    const element = document.createElement(tagName);
    for (const [name, value] of Object.entries(attributes)) {
        if (value !== false && value !== null && value !== undefined) {
            element.setAttribute(name, value === true ? "" : String(value));
        }
    }
    for (const child of children.flat(Infinity)) {
        if (child !== false && child !== null && child !== undefined) {
            element.append(child instanceof Node ? child : String(child));
        }
    }
    return element;
}

/**
 * Renders HTML produced by GitHub (already sanitized there). `setHTML` sanitizes it again,
 * dropping scripts, event handlers and the like whatever its origin.
 *
 * @param {string} html
 */
export function renderHtml(html) {
    const element = h("div", { class: "markdown" });
    element.setHTML(html);
    return element;
}

/**
 * Only lets through `https:` URLs, so that a value from the API can never be a `javascript:` URL.
 *
 * @param {string | null} url
 */
export function safeUrl(url) {
    try {
        return url && new URL(url).protocol === "https:" ? url : null;
    } catch {
        return null;
    }
}

const relativeTimeFormat = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
