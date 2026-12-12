/**
 * @file src/macros.js
 * @description Exposes NPC field data as SillyTavern macros.
 *
 * The extension itself is a DATABASE: until this file it only rendered all
 * scoped NPCs into one injected prompt block, so no other surface (character
 * card, system prompt, Quick Reply, another extension's prompt) could reach a
 * single field. Now every field is a macro:
 *
 *   {{npccount}}                     number of NPCs in the current scope
 *   {{npcnames}}                     their names, comma-separated
 *   {{npc_active_<field>}}           that field for EVERY NPC in scope
 *   {{npc_active}}                   every NPC's whole rendered sheet
 *   {{npc_mira_voss}}                one NPC's whole rendered sheet
 *   {{npc_mira_voss_appearance}}     one field of one NPC
 *
 * Macro identifiers may only contain letters, digits, `_` and `-` (SillyTavern's
 * macro lexer: /^[a-zA-Z][\w-_]*$/), so a name is slugified — "Mira Voss"
 * becomes `mira_voss`. Matching is case-insensitive, so `{{npc_Mira_Voss_Name}}`
 * works too.
 *
 * Registration goes through SillyTavern's macro registry (the current
 * `macros.registry`, falling back to the legacy `MacrosParser` that ST bridges
 * into it), so this works on both engines. Values are registered as FUNCTIONS
 * and re-read the live record, so neither a chat switch nor a field edit can
 * leave a macro serving a stale snapshot; the KEY SET is rebuilt whenever the
 * store changes or the chat switches (scope membership is per-chat/character/
 * persona).
 */

import { getActiveContextNpcs, getNpcById } from './db/sqlite-store.js';
import { renderNpcSheet } from './injection.js';

/** Macro name prefix for per-NPC keys. Built-ins use the unprefixed `npc*`. */
const KEY_PREFIX = 'npc_';

/**
 * Slugifies a name/label into a macro-safe identifier fragment.
 * @param {unknown} value
 * @returns {string}
 */
export function npcSlug(value) {
    return String(value ?? '')
        .toLowerCase()
        // Unicode-aware so non-Latin names still produce a key (SillyTavern's
        // legacy macro engine matches any key; the experimental engine only
        // accepts ASCII identifiers and will skip those keys).
        .replace(/[^\p{L}\p{N}]+/gu, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 40);
}

/**
 * The field sources of one NPC record, keyed by the token that appears in the
 * macro name. `blocks` are matched by BOTH id and label, so a custom block named
 * "Weapons" is reachable as `{{npc_vane_weapons}}`.
 * @param {Object} npc
 * @returns {Map<string, string>}
 */
export function npcFieldValues(npc) {
    const out = new Map();
    const put = (token, value) => {
        const key = npcSlug(token);
        if (!key) return;
        const text = value === undefined || value === null ? '' : String(value).trim();
        // first writer wins, so the canonical `name` cannot be shadowed by a
        // block that happens to be labelled "Name"
        if (!out.has(key)) out.set(key, text);
    };

    put('name', npc?.name);
    put('aliases', npc?.aliases);
    put('group', npc?.group_name);
    put('group_name', npc?.group_name);
    put('location', npc?.location_keywords);
    put('location_keywords', npc?.location_keywords);
    put('relationship', npc?.relationship_summary);

    const blocks = Array.isArray(npc?.blocks) ? npc.blocks : [];
    for (const block of blocks) {
        if (!block) continue;
        const value = typeof block.value === 'string' ? block.value : '';
        if (!value.trim()) continue;
        if (block.id) put(block.id, value);
        if (block.label) put(block.label, value);
    }
    return out;
}

/**
 * Keeps only records that can be addressed as a macro (a non-blank name).
 * @param {unknown} npcs
 * @returns {Array<Object>}
 */
function namedNpcs(npcs) {
    return Array.isArray(npcs) ? npcs.filter((n) => n && String(n.name ?? '').trim()) : [];
}

/**
 * Aggregate (scope-wide) macro prefixes: `{{npc_active_appearance}}`. Two
 * spellings because people write both; both resolve to the same field.
 */
const AGGREGATE_PREFIXES = ['npc_active_', 'npc_actives_'];

/**
 * Field tokens people commonly mistype, mapped to the real token. Registered
 * as extra keys, never as a rename of the canonical one.
 */
const FIELD_TOKEN_ALIASES = {
    apperance: 'appearance',
    apearance: 'appearance',
    personallity: 'personality',
};

/**
 * Renders one field for EVERY NPC in scope — `Name: value`, one NPC per line.
 * A multi-line value keeps its own line breaks under the prefix, which reads
 * as a continuation of that NPC's entry.
 *
 * `name` is special-cased: `Name: Name` is noise, so it degrades to the plain
 * comma-separated list (same text as `{{npcnames}}`).
 *
 * @param {Array<Object>} records
 * @param {string} field
 * @returns {string}
 */
function renderActiveField(records, field) {
    if (field === 'name') {
        return records.map((n) => String(n.name).trim()).join(', ');
    }
    const lines = [];
    for (const npc of records) {
        const text = npcFieldValues(npc).get(field) ?? '';
        if (!text) continue;
        lines.push(`${String(npc.name).trim()}: ${text}`);
    }
    return lines.join('\n');
}

/**
 * Builds the macro definitions for a list of (already scope-filtered) NPCs.
 *
 * The list decides the KEY SET (which macros exist right now); values are read
 * through `live` at substitution time so a macro never serves a snapshot taken
 * when it was registered. That distinction is load-bearing: `npccount` /
 * `npcnames` used to close over the boot-time list (empty, because no chat was
 * open yet), and because the key was already registered they were never rebuilt
 * — so they answered "nothing" forever while per-NPC keys registered later
 * worked. Field edits had the same shape of staleness, only quieter.
 *
 * Three families of keys:
 *   {{npccount}} / {{npcnames}}          scope summary
 *   {{npc_active_<field>}}               that field for EVERY NPC in scope
 *   {{npc_<name>[_<field>]}}             one NPC (sheet / single field)
 *
 * Aggregate keys are written first and per-NPC keys never overwrite them, so an
 * NPC literally named "Active" cannot shadow `{{npc_active_appearance}}`.
 *
 * Pure so it can be tested without a SillyTavern context; the caller supplies
 * the NPC list it wants exposed and, optionally, how to re-read it.
 *
 * @param {Array<Object>} npcs
 * @param {{npcs?: () => Array<Object>, npc?: (id: string) => Object|undefined}} [live]
 * @returns {Map<string, {description: string, value: () => string}>}
 */
export function buildNpcMacros(npcs, live = {}) {
    const list = namedNpcs(npcs);
    /** The current scope, re-read on every substitution when available. */
    const liveList = () => {
        if (typeof live.npcs !== 'function') return list;
        try {
            return namedNpcs(live.npcs());
        } catch {
            return list;
        }
    };
    /** The freshest copy of one record, by id — so field edits are picked up. */
    const liveRecord = (npc) => {
        if (typeof live.npc !== 'function' || !npc?.id) return npc;
        try {
            return live.npc(npc.id) ?? npc;
        } catch {
            return npc;
        }
    };

    /** @type {Map<string, {description: string, value: () => string}>} */
    const defs = new Map();

    defs.set('npccount', {
        description: 'NPC Tracker: number of NPCs in the current scope',
        value: () => String(liveList().length),
    });
    defs.set('npcnames', {
        description: 'NPC Tracker: names of the NPCs in the current scope',
        value: () => liveList().map((n) => String(n.name).trim()).join(', '),
    });

    // ---- scope-wide field aggregates -------------------------------------
    // The union of fields present across the scope decides which aggregate keys
    // exist. A field nobody in scope has a value for is not registered, so a
    // typo'd field name is distinguishable from an empty one.
    const aggregateFields = new Set();
    for (const npc of list) {
        for (const [field, text] of npcFieldValues(npc)) {
            if (!text && field !== 'name') continue;
            aggregateFields.add(field);
        }
    }

    defs.set('npc_active', {
        description: 'NPC Tracker: every NPC in scope (full sheets)',
        value: () => liveList().map((n) => renderNpcSheet(n)).join('\n\n'),
    });
    defs.set('npc_actives', {
        description: 'NPC Tracker: every NPC in scope (full sheets)',
        value: () => liveList().map((n) => renderNpcSheet(n)).join('\n\n'),
    });

    for (const field of aggregateFields) {
        const misspellings = Object.entries(FIELD_TOKEN_ALIASES)
            .filter(([, canonical]) => canonical === field)
            .map(([typo]) => typo);
        const spellings = new Set([field, ...misspellings]);
        for (const spelling of spellings) {
            for (const prefix of AGGREGATE_PREFIXES) {
                const key = `${prefix}${spelling}`;
                if (defs.has(key)) continue;
                defs.set(key, {
                    description: `NPC Tracker: ${spelling} of every NPC in scope`,
                    value: () => renderActiveField(liveList(), field),
                });
            }
        }
    }

    // ---- per-NPC keys -----------------------------------------------------
    // `setIfFree`: aggregates (and earlier NPCs) win a collision — a macro must
    // mean one thing, and the scope-wide meaning is the more useful one.
    const setIfFree = (key, def) => {
        if (defs.has(key)) return;
        defs.set(key, def);
    };

    for (const npc of list) {
        const slug = npcSlug(npc.name);
        if (!slug) continue;

        setIfFree(`${KEY_PREFIX}${slug}`, {
            description: `NPC Tracker: ${npc.name} (full sheet)`,
            value: () => renderNpcSheet(liveRecord(npc)),
        });

        for (const field of npcFieldValues(npc).keys()) {
            setIfFree(`${KEY_PREFIX}${slug}_${field}`, {
                description: `NPC Tracker: ${npc.name} — ${field}`,
                value: () => npcFieldValues(liveRecord(npc)).get(field) ?? '',
            });
        }
    }
    return defs;
}

// ------------------------------------------------------------------ registry
// SillyTavern's macro modules are served from public/scripts/. This file lives
// at public/scripts/extensions/third-party/<repo>/src/macros.js, so the way up
// is: src → <repo> → third-party → extensions → scripts. (An earlier build
// carried one `scripts/` segment too many and asked for /scripts/scripts/…,
// which the static server answers with its HTML 404 page — the browser then
// refuses the import with a "disallowed MIME type (text/html)" error.)
//
// Two candidates so the same build works on old and new SillyTavern:
//   1. public/scripts/macros/macro-system.js — the current engine (preferred)
//   2. public/scripts/macros.js             — legacy MacrosParser, which newer
//                                              ST versions bridge into the engine
const MACRO_MODULE_CANDIDATES = [
    '../../../../macros/macro-system.js',
    '../../../../macros.js',
];

/**
 * Resolves the candidate macro-module URLs against a module URL, relative to
 * the `src/` directory this file is served from. Pure so it can be asserted in
 * a plain node test.
 * @param {string} baseUrl - e.g. import.meta.url
 * @returns {string[]}
 */
export function macroModuleUrls(baseUrl) {
    return MACRO_MODULE_CANDIDATES.map((rel) => new URL(rel, baseUrl).href);
}

/** @type {{register:(key:string, description:string, fn:()=>string)=>void, unregister:(key:string)=>void}|null} */
let backend = null;
/** Keys the backend refused (e.g. non-ASCII under the experimental engine). */
const rejectedKeys = new Set();
/** @type {Set<string>} */
const registeredKeys = new Set();
let refreshTimer = null;

/**
 * Finds and adapts SillyTavern's macro registry. Not memoised on failure: a
 * failed dynamic import is already cached by the browser, so retrying costs
 * nothing and lets the macros start working once ST is fully booted.
 * @returns {Promise<typeof backend>}
 */
async function loadBackend() {
    if (backend) return backend;

    for (const url of macroModuleUrls(import.meta.url)) {
        let mod;
        try {
            mod = await import(url);
        } catch (err) {
            console.debug(`[NPC Tracker] Macro module not available (${url}):`, err);
            continue;
        }

        // Current engine: macros.registry.registerMacro(key, options).
        const registry = mod?.macros?.registry;
        if (registry && typeof registry.registerMacro === 'function') {
            backend = {
                register: (key, description, fn) =>
                    registry.registerMacro(key, { category: 'utility', description, handler: fn }),
                unregister: (key) => {
                    try {
                        registry.unregisterMacro(key);
                    } catch {
                        // not registered — nothing to undo
                    }
                },
            };
            return backend;
        }

        // Legacy engine: MacrosParser.registerMacro(key, handler, description).
        const P = mod?.MacrosParser;
        if (P && typeof P.registerMacro === 'function') {
            backend = {
                register: (key, description, fn) => P.registerMacro(key, fn, description),
                unregister: (key) => {
                    try {
                        P.unregisterMacro(key);
                    } catch {
                        // not registered under this engine — nothing to undo
                    }
                },
            };
            return backend;
        }
    }

    console.debug('[NPC Tracker] Macro registry not found — NPC macros are disabled.');
    return null;
}

/**
 * Rebuilds the macro key set from the NPCs currently in scope.
 * Safe to call often — it is debounced and only registers/unregisters what
 * changed, so a prompt run never pays for a full re-registration.
 * @returns {Promise<void>}
 */
export async function refreshNpcMacros() {
    const reg = await loadBackend();
    if (!reg) return;

    // Key set from the CURRENT scope; values re-read the store at substitution
    // time, so an NPC filed (or a field edited) after this registration still
    // resolves correctly without waiting for a re-registration.
    const defs = buildNpcMacros(getActiveContextNpcs(), {
        npcs: getActiveContextNpcs,
        npc: getNpcById,
    });

    for (const key of Array.from(registeredKeys)) {
        if (!defs.has(key)) {
            reg.unregister(key);
            registeredKeys.delete(key);
        }
    }
    for (const [key, def] of defs) {
        if (registeredKeys.has(key) || rejectedKeys.has(key)) continue;
        try {
            reg.register(key, def.description, def.value);
            registeredKeys.add(key);
        } catch (err) {
            // The experimental engine only accepts ASCII identifiers, so a
            // non-Latin name is refused for good — remember it instead of
            // retrying (and logging) on every refresh.
            rejectedKeys.add(key);
            console.debug(`[NPC Tracker] Could not register macro {{${key}}}:`, err);
        }
    }
}

/** Debounced refresh — the store notifies on every mutation. */
export function scheduleMacroRefresh(delayMs = 60) {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void refreshNpcMacros();
    }, delayMs);
}

/** Names of the currently registered macros (settings UI / diagnostics). */
export function getRegisteredNpcMacros() {
    return Array.from(registeredKeys).sort();
}
