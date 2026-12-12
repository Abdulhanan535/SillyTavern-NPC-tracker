import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNpcMacros, macroModuleUrls, npcFieldValues, npcSlug } from '../src/macros.js';

const npc = (over = {}) => ({
    id: 'n1',
    name: 'Mira Voss',
    aliases: 'Voss, Mira',
    group_name: 'Mirai Industries IT',
    location_keywords: 'R&D floor, Level 4',
    relationship_summary: 'Cautious ally.',
    blocks: [
        { id: 'appearance', label: 'Appearance', value: 'Tall, grey eyes, scar on the jaw.' },
        { id: 'personality', label: 'Personality', value: 'Blunt, patient with machines.' },
        { id: 'custom_weapons', label: 'Weapons', value: 'Cutlass and twin flintlocks.' },
        { id: 'empty_one', label: 'Empty One', value: '   ' },
    ],
    ...over,
});

test('npcSlug - builds macro-safe fragments', () => {
    assert.equal(npcSlug('Mira Voss'), 'mira_voss');
    assert.equal(npcSlug('Dr. Vane!'), 'dr_vane');
    assert.equal(npcSlug('  Mirai  '), 'mirai');
    assert.equal(npcSlug(''), '');
    assert.equal(npcSlug(null), '');
    // non-Latin names survive (legacy engine matches any key)
    assert.equal(npcSlug('ミラ'), 'ミラ');
});

test('npcFieldValues - exposes core fields and every block by id and label', () => {
    const values = npcFieldValues(npc());
    assert.equal(values.get('name'), 'Mira Voss');
    assert.equal(values.get('aliases'), 'Voss, Mira');
    assert.equal(values.get('group'), 'Mirai Industries IT');
    assert.equal(values.get('location'), 'R&D floor, Level 4');
    assert.equal(values.get('relationship'), 'Cautious ally.');
    assert.equal(values.get('appearance'), 'Tall, grey eyes, scar on the jaw.');
    assert.equal(values.get('personality'), 'Blunt, patient with machines.');
    // custom block reachable by BOTH its id and its label
    assert.equal(values.get('custom_weapons'), 'Cutlass and twin flintlocks.');
    assert.equal(values.get('weapons'), 'Cutlass and twin flintlocks.');
    // blank blocks are not exposed
    assert.equal(values.has('empty_one'), false);
});

test('npcFieldValues - a block labelled "Name" cannot shadow the record name', () => {
    const values = npcFieldValues({
        name: 'Real Name',
        blocks: [{ id: 'x', label: 'Name', value: 'Impostor' }],
    });
    assert.equal(values.get('name'), 'Real Name');
});

test('buildNpcMacros - count and names', () => {
    const defs = buildNpcMacros([npc(), npc({ name: 'Jax', blocks: [] })]);
    assert.equal(defs.get('npccount').value(), '2');
    assert.equal(defs.get('npcnames').value(), 'Mira Voss, Jax');
});

test('buildNpcMacros - whole sheet and per-field macros', () => {
    const defs = buildNpcMacros([npc()]);

    const sheet = defs.get('npc_mira_voss');
    assert.ok(sheet, 'whole-sheet macro should exist');
    assert.match(sheet.value(), /### NPC: Mira Voss/);
    assert.match(sheet.value(), /Cutlass and twin flintlocks\./);

    assert.equal(defs.get('npc_mira_voss_appearance').value(), 'Tall, grey eyes, scar on the jaw.');
    assert.equal(defs.get('npc_mira_voss_name').value(), 'Mira Voss');
    assert.equal(defs.get('npc_mira_voss_location').value(), 'R&D floor, Level 4');
    assert.equal(defs.get('npc_mira_voss_weapons').value(), 'Cutlass and twin flintlocks.');
});

test('buildNpcMacros - blank field resolves to an empty string', () => {
    const defs = buildNpcMacros([npc({ aliases: '' })]);
    assert.equal(defs.get('npc_mira_voss_aliases').value(), '');
});

test('buildNpcMacros - unnamed NPCs are skipped, empty store is safe', () => {
    const defs = buildNpcMacros([npc({ name: '   ' })]);
    assert.equal(defs.get('npccount').value(), '0'); // unnamed records are not exposed
    assert.equal(defs.has('npc_'), false);
    assert.equal(buildNpcMacros([]).get('npccount').value(), '0');
    assert.equal(buildNpcMacros(null).get('npcnames').value(), '');
});

test('macroModuleUrls - resolves ST macro modules from public/scripts', () => {
    const base = 'http://localhost:8000/scripts/extensions/third-party/SillyTavern-NPC-tracker/src/macros.js';
    assert.deepEqual(macroModuleUrls(base), [
        'http://localhost:8000/scripts/macros/macro-system.js',
        'http://localhost:8000/scripts/macros.js',
    ]);
});

test('buildNpcMacros - built-ins read the LIVE scope, not the registration snapshot', () => {
    // Registered at boot, before any chat was open: the key set exists with an
    // empty list, and it is never re-registered later.
    const scope = [];
    const defs = buildNpcMacros(scope, { npcs: () => scope });

    assert.equal(defs.get('npccount').value(), '0');
    assert.equal(defs.get('npcnames').value(), '');

    scope.push(npc(), npc({ name: 'Jax', blocks: [] }));

    assert.equal(defs.get('npccount').value(), '2');
    assert.equal(defs.get('npcnames').value(), 'Mira Voss, Jax');

    // the scope empties again (chat switch): no stale names survive
    scope.length = 0;
    assert.equal(defs.get('npcnames').value(), '');
});

test('buildNpcMacros - per-field values re-read the record by id', () => {
    const record = npc();
    const defs = buildNpcMacros([record], { npc: (id) => (id === record.id ? record : undefined) });

    // registered before the edit
    assert.equal(defs.get('npc_mira_voss_appearance').value(), 'Tall, grey eyes, scar on the jaw.');

    record.blocks = record.blocks.map((b) =>
        b.id === 'appearance' ? { ...b, value: 'Short, green eyes, no scar.' } : b,
    );

    assert.equal(defs.get('npc_mira_voss_appearance').value(), 'Short, green eyes, no scar.');
    assert.match(defs.get('npc_mira_voss').value(), /Short, green eyes, no scar\./);
});

test('buildNpcMacros - a live lookup that throws falls back to the snapshot', () => {
    const defs = buildNpcMacros([npc()], {
        npcs: () => {
            throw new Error('no context');
        },
        npc: () => {
            throw new Error('no context');
        },
    });
    assert.equal(defs.get('npcnames').value(), 'Mira Voss');
    assert.equal(defs.get('npc_mira_voss_appearance').value(), 'Tall, grey eyes, scar on the jaw.');
});

test('buildNpcMacros - scope-wide field aggregates', () => {
    const second = npc({
        id: 'n2',
        name: 'Jax',
        aliases: '',
        group_name: 'Dock Crew',
        location_keywords: 'Pier 9',
        relationship_summary: 'Owes Mira a favour.',
        blocks: [
            { id: 'appearance', label: 'Appearance', value: 'Wiry, sunburnt, missing a tooth.' },
            { id: 'custom_weapons', label: 'Weapons', value: 'A length of chain.' },
        ],
    });
    const defs = buildNpcMacros([npc(), second]);

    assert.equal(
        defs.get('npc_active_appearance').value(),
        'Mira Voss: Tall, grey eyes, scar on the jaw.\nJax: Wiry, sunburnt, missing a tooth.',
    );
    assert.equal(defs.get('npc_active_location').value(), 'Mira Voss: R&D floor, Level 4\nJax: Pier 9');
    assert.equal(defs.get('npc_active_relationship').value(), 'Mira Voss: Cautious ally.\nJax: Owes Mira a favour.');
    assert.equal(defs.get('npc_active_weapons').value(), 'Mira Voss: Cutlass and twin flintlocks.\nJax: A length of chain.');

    // `name` degrades to the plain list instead of "Name: Name"
    assert.equal(defs.get('npc_active_name').value(), 'Mira Voss, Jax');
});

test('buildNpcMacros - aggregate aliases: plural prefix and common misspellings', () => {
    const defs = buildNpcMacros([npc()]);
    for (const key of [
        'npc_active_appearance',
        'npc_actives_appearance',
        'npc_active_apperance',
        'npc_actives_apperance',
        'npc_active_apearance',
        'npc_active_personallity',
    ]) {
        assert.ok(defs.has(key), `missing aggregate alias: ${key}`);
    }
    assert.equal(defs.get('npc_actives_apperance').value(), defs.get('npc_active_appearance').value());
    assert.equal(defs.get('npc_active_personallity').value(), 'Mira Voss: Blunt, patient with machines.');
});

test('buildNpcMacros - {{npc_active}} renders every sheet', () => {
    const value = buildNpcMacros([npc(), npc({ name: 'Jax', blocks: [] })]).get('npc_active').value();
    assert.match(value, /### NPC: Mira Voss/);
    assert.match(value, /### NPC: Jax/);
    assert.equal(buildNpcMacros([]).get('npc_actives').value(), '');
});

test('buildNpcMacros - aggregates follow the live scope and are not registered for absent fields', () => {
    const scope = [npc({ blocks: [{ id: 'appearance', label: 'Appearance', value: 'Scarred.' }] })];
    const defs = buildNpcMacros(scope, { npcs: () => scope });

    assert.equal(defs.get('npc_active_appearance').value(), 'Mira Voss: Scarred.');
    scope.push(npc({ name: 'Jax', blocks: [{ id: 'appearance', label: 'Appearance', value: 'Sunburnt.' }] }));
    assert.equal(defs.get('npc_active_appearance').value(), 'Mira Voss: Scarred.\nJax: Sunburnt.');

    // nobody in scope has a weapons block, so the key does not exist at all
    assert.equal(defs.has('npc_active_weapons'), false);
});

test('buildNpcMacros - an NPC named "Active" cannot shadow the aggregate keys', () => {
    const defs = buildNpcMacros([
        { id: 'n9', name: 'Active', blocks: [{ id: 'appearance', label: 'Appearance', value: 'Impostor.' }] },
        npc(),
    ]);
    // aggregate wins: it reports BOTH NPCs
    assert.equal(
        defs.get('npc_active_appearance').value(),
        'Active: Impostor.\nMira Voss: Tall, grey eyes, scar on the jaw.',
    );
    // and the impostor is still reachable by its own name
    assert.equal(defs.get('npc_active_appearance').value().includes('Mira Voss'), true);
});

test('buildNpcMacros - keys satisfy the macro identifier grammar', () => {
    const defs = buildNpcMacros([npc()]);
    for (const key of defs.keys()) {
        assert.match(key, /^[a-zA-Z][\w-]*$/, `bad macro key: ${key}`);
    }
});
