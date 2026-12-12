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
/** @type {{register:(key:string, description:string, fn:()=>string)=>void, unregister:(key:string)=>void}|null} */
let backend = null;
let backendTried = false;
/** @type {Set<string>} */
const registeredKeys = new Set();
let refreshTimer = null;

async function loadBackend() {
    if (backendTried) return backend;
    backendTried = true;
    try {
        // this file lives at public/scripts/extensions/third-party/<repo>/src/,
        // so four levels up is public/scripts/macros.js
        const mod = await import(new URL('../../../../scripts/macros.js', import.meta.url).href);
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
        }
    } catch (err) {
        console.debug('[NPC Tracker] Macro registry not available:', err);
    }
    return backend;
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
        if (registeredKeys.has(key)) continue;
        try {
            reg.register(key, def.description, def.value);
            registeredKeys.add(key);
        } catch (err) {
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
