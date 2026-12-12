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
 *   {{npc_mira_voss}}                one NPC's whole rendered sheet
 *   {{npc_mira_voss_appearance}}     one field of one NPC
 *
 * Macro identifiers may only contain letters, digits, `_` and `-` (SillyTavern's
 * macro lexer: /^[a-zA-Z][\w-_]*$/), so a name is slugified — "Mira Voss"
 * becomes `mira_voss`. Matching is case-insensitive, so `{{npc_Mira_Voss_Name}}`
 * works too.
 *
 * Registration goes through MacrosParser, which ST bridges into the new macro
 * engine internally — so this works with both the legacy and the experimental
 * macro engine, on every ST version that has ever shipped the deprecation
 * shim. Values are registered as FUNCTIONS, so a field is read at substitution
 * time; the key set is rebuilt whenever the store changes or the chat switches
 * (scope membership is per-chat/character/persona).
 */

import { getActiveContextNpcs } from './db/sqlite-store.js';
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
 * Builds the macro definitions for a list of (already scope-filtered) NPCs.
 * Pure so it can be tested without a SillyTavern context; the caller supplies
 * the NPC list it wants exposed.
 *
 * @param {Array<Object>} npcs
 * @returns {Map<string, {description: string, value: () => string}>}
 */
export function buildNpcMacros(npcs) {
    const list = Array.isArray(npcs) ? npcs.filter((n) => n && String(n.name ?? '').trim()) : [];
    /** @type {Map<string, {description: string, value: () => string}>} */
    const defs = new Map();

    defs.set('npccount', {
        description: 'NPC Tracker: number of NPCs in the current scope',
        value: () => String(list.length),
    });
    defs.set('npcnames', {
        description: 'NPC Tracker: names of the NPCs in the current scope',
        value: () => list.map((n) => String(n.name).trim()).join(', '),
    });

    for (const npc of list) {
        const slug = npcSlug(npc.name);
        if (!slug) continue;

        defs.set(`${KEY_PREFIX}${slug}`, {
            description: `NPC Tracker: ${npc.name} (full sheet)`,
            value: () => renderNpcSheet(npc),
        });

        for (const [field, text] of npcFieldValues(npc)) {
            defs.set(`${KEY_PREFIX}${slug}_${field}`, {
                description: `NPC Tracker: ${npc.name} — ${field}`,
                value: () => text,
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

    const defs = buildNpcMacros(getActiveContextNpcs());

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
