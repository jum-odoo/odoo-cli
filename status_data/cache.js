/**
 * Minimal key/value cache persisted in IndexedDB. It is only a cache: every failure (no
 * IndexedDB, quota, corrupted database...) is logged and treated as a miss.
 */

const DB_NAME = "odoo-status";
const DB_VERSION = 1;
/** Object stores, created on first use; add one here (and bump `DB_VERSION`) to use it. */
const STORES = ["details"];

/**
 * @param {string} store
 * @param {string} key
 * @returns {Promise<any>} undefined if missing or unavailable
 */
export async function cacheGet(store, key) {
    try {
        return await request(store, "readonly", (objectStore) => objectStore.get(key));
    } catch (error) {
        console.warn(`Cache read failed (${store}/${key}):`, error);
        return undefined;
    }
}

/**
 * @param {string} store
 * @param {string} key
 * @param {unknown} value
 */
export async function cacheSet(store, key, value) {
    try {
        await request(store, "readwrite", (objectStore) => objectStore.put(value, key));
    } catch (error) {
        console.warn(`Cache write failed (${store}/${key}):`, error);
    }
}

function openDatabase() {
    dbPromise ||= new Promise((resolve, reject) => {
        const openRequest = indexedDB.open(DB_NAME, DB_VERSION);
        openRequest.onupgradeneeded = () => {
            for (const store of STORES) {
                if (!openRequest.result.objectStoreNames.contains(store)) {
                    openRequest.result.createObjectStore(store);
                }
            }
        };
        openRequest.onsuccess = () => resolve(openRequest.result);
        openRequest.onerror = () => reject(openRequest.error);
    });
    return dbPromise;
}

/**
 * @param {string} store
 * @param {IDBTransactionMode} mode
 * @param {(objectStore: IDBObjectStore) => IDBRequest} callback
 */
async function request(store, mode, callback) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
        const idbRequest = callback(db.transaction(store, mode).objectStore(store));
        idbRequest.onsuccess = () => resolve(idbRequest.result);
        idbRequest.onerror = () => reject(idbRequest.error);
    });
}

/** @type {Promise<IDBDatabase> | null} */
let dbPromise = null;
