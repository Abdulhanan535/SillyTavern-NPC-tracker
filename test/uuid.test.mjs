import test from 'node:test';
import assert from 'node:assert/strict';
import { generateUuid } from '../src/db/sqlite-store.js';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Run `fn` with globalThis.crypto temporarily replaced, then restore it. */
function withCrypto(value, fn) {
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    try {
        if (value === undefined) {
            delete globalThis.crypto;
        } else {
            Object.defineProperty(globalThis, 'crypto', {
                value,
                configurable: true,
                writable: true,
            });
        }
        return fn();
    } finally {
        if (desc) Object.defineProperty(globalThis, 'crypto', desc);
        else delete globalThis.crypto;
    }
}

test('generateUuid - returns a v4 UUID on a secure context', () => {
    const id = generateUuid();
    assert.match(id, UUID_V4);
});

test('generateUuid - unique across calls', () => {
    const seen = new Set();
    for (let i = 0; i < 200; i++) seen.add(generateUuid());
    assert.equal(seen.size, 200);
});

test('generateUuid - works without crypto.randomUUID (plain http / insecure context)', () => {
    // This is the reported bug: SillyTavern on http://<lan-ip>:8000, where
    // crypto.randomUUID is undefined but getRandomValues still exists.
    const fake = {
        getRandomValues(arr) {
            for (let i = 0; i < arr.length; i++) arr[i] = i * 7 % 256;
            return arr;
        },
    };
    const id = withCrypto(fake, () => generateUuid());
    assert.match(id, UUID_V4);
});

test('generateUuid - works with no crypto object at all', () => {
    const id = withCrypto(undefined, () => generateUuid());
    assert.match(id, UUID_V4);
});

test('generateUuid - survives a throwing randomUUID implementation', () => {
    const fake = {
        randomUUID() {
            throw new Error('not allowed here');
        },
        getRandomValues(arr) {
            for (let i = 0; i < arr.length; i++) arr[i] = (i * 13 + 5) % 256;
            return arr;
        },
    };
    const id = withCrypto(fake, () => generateUuid());
    assert.match(id, UUID_V4);
});
