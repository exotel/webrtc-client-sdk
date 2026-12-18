// VST-2809 / VST-2810: the dispatcher's handling of each reply, the send
// timeout and the per-subscriber filter
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventDispatcher } from '../src/eventShipper/EventDispatcher.js';
import { MetricsControl } from '../src/eventShipper/MetricsControl.js';
import { EventStorage } from '../src/eventShipper/EventStorage.js';

const EP = 'https://voipsdk-metrics.example.com';
const TOKEN = `${Buffer.from('{"alg":"ES256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ ctl: { ep: EP } })).toString('base64url')}.sig`;

function fakeStorage(events = []) {
    return {
        rows: [...events],
        deleted: [],
        retried: [],
        fetchArgs: null,
        async purgeOlderThan() {},
        async fetchPendingEvents(limit, sdk, acc, user) {
            this.fetchArgs = { limit, acc, user };
            return this.rows.slice(0, limit);
        },
        async deleteEvent(id) { this.deleted.push(id); },
        async incrementRetryCount(id) { this.retried.push(id); }
    };
}

function setup(events, user = 'agent01') {
    const control = new MetricsControl({ now: () => 1_000_000, random: () => 1 });
    control.setToken(TOKEN);
    const storage = fakeStorage(events);
    const shipper = { control, eventStorage: storage, accountSid: 'acc1', eventTags: { user_name: user } };
    return { d: new EventDispatcher(shipper), control, storage };
}

function ev(id, type = 'call_start') {
    return { id, event_type: type, event_data: {}, event_tags: { account_sid: 'acc1', user_name: 'agent01' }, timestamp: id };
}

const realFetch = globalThis.fetch;
let reply;
let requests;
beforeEach(() => {
    requests = [];
    globalThis.fetch = async (url, init) => {
        requests.push({ url, init });
        return typeof reply === 'function' ? reply(init) : reply;
    };
});
afterEach(() => { globalThis.fetch = realFetch; });

function res(status, body = null, headers = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (h) => headers[h] ?? null },
        json: async () => { if (body === null) throw new Error('no body'); return body; }
    };
}

test('sends with the Bearer token and deletes events on 200', async () => {
    const { d, storage } = setup([ev(1), ev(2)]);
    reply = res(200, { msg: 'Success', accepted: 2 });
    await d.runCycle();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, EP + '/api/v1/events');
    assert.equal(requests[0].init.headers.Authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(storage.deleted, [1, 2]);
});

test('fetches only the current subscriber\'s events', async () => {
    const { d, storage } = setup([ev(1)], 'agent02');
    reply = res(200, {});
    await d.runCycle();
    assert.deepEqual(storage.fetchArgs, { limit: 200, acc: 'acc1', user: 'agent02' });
});

test('401 keeps events and waits for a new token', async () => {
    const { d, storage, control } = setup([ev(1)]);
    reply = res(401, { msg: 'failed' });
    await d.runCycle();
    assert.deepEqual(storage.deleted, []);
    assert.deepEqual(storage.retried, []);
    assert.equal(control.canDispatch().reason, 'waiting_for_new_token');
});

test('403 enabled:false stops sending and keeps events', async () => {
    const { d, storage, control } = setup([ev(1)]);
    reply = res(403, { enabled: false });
    await d.runCycle();
    assert.deepEqual(storage.deleted, []);
    assert.equal(control.canDispatch().reason, 'disabled_by_server');
});

test('429 pauses with Retry-After and keeps events', async () => {
    const { d, storage, control } = setup([ev(1)]);
    reply = res(429, { pause_until: 0 }, { 'Retry-After': '60' });
    await d.runCycle();
    assert.deepEqual(storage.deleted, []);
    assert.equal(control.pausedUntil, 1_000_000 + 60_000);
});

test('413 halves the next batch; a single oversize event is dropped', async () => {
    const { d, storage, control } = setup([ev(1), ev(2)]);
    reply = res(413, { max_bytes: 262144 });
    await d.runCycle();
    assert.deepEqual(storage.deleted, []);
    assert.equal(control.maxEvents(), 100);

    const one = setup([ev(3)]);
    await one.d.runCycle();
    assert.deepEqual(one.storage.deleted, [3]);
});

test('400 and 422 drop the batch', async () => {
    for (const status of [400, 422]) {
        const { d, storage } = setup([ev(1)]);
        reply = res(status, null);
        await d.runCycle();
        assert.deepEqual(storage.deleted, [1], `status ${status}`);
    }
});

test('5xx keeps events, counts a retry and backs off', async () => {
    const { d, storage, control } = setup([ev(1)]);
    reply = res(503, null);
    await d.runCycle();
    assert.deepEqual(storage.deleted, []);
    assert.deepEqual(storage.retried, [1]);
    assert.equal(control.canDispatch().reason, 'backoff');
});

test('a network error backs off without touching events', async () => {
    const { d, storage, control } = setup([ev(1)]);
    reply = () => { throw new TypeError('Failed to fetch'); };
    await d.runCycle();
    assert.deepEqual(storage.deleted, []);
    assert.equal(control.canDispatch().reason, 'backoff');
});

test('a POST with no reply is aborted, so later cycles still run', async () => {
    const { d, control } = setup([ev(1)]);
    d.sendTimeoutMs = 20;
    reply = (init) => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
        });
    });
    await d.dispatchCycle();
    assert.equal(d.inFlight, false);
    assert.equal(control.canDispatch().reason, 'backoff');
});

test('nothing is sent while the gate is closed', async () => {
    const { d, control } = setup([ev(1)]);
    control.clearToken();
    reply = res(200, {});
    await d.runCycle();
    assert.equal(requests.length, 0);
});

test('events of groups turned off are deleted, not sent', async () => {
    const { d, storage, control } = setup([ev(1, 'rtp_stats'), ev(2, 'call_start')]);
    control.applyCtl({ ep: EP, ev: 4 }); // CALL only
    reply = res(200, {});
    await d.runCycle();
    const sent = JSON.parse(requests[0].init.body).events.map(e => e.event_type);
    assert.deepEqual(sent, ['call_start']);
    assert.deepEqual(storage.deleted.sort(), [1, 2]);
});

test('only one tab sends per cycle when Web Locks are available', async () => {
    const { d } = setup([ev(1)]);
    reply = res(200, {});
    const held = { value: false };
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { locks: { request: async (name, opts, cb) => cb(held.value ? null : { name }) } }
    });
    try {
        held.value = true;        // another tab holds the lock
        await d.dispatchCycle();
        assert.equal(requests.length, 0);
        held.value = false;
        await d.dispatchCycle();
        assert.equal(requests.length, 1);
    } finally {
        if (original) Object.defineProperty(globalThis, 'navigator', original);
        else delete globalThis.navigator;
    }
});

test('EventStorage.matchesUser filters by user_name; null means no filter', () => {
    const s = new EventStorage();
    const e = { event_tags: { user_name: 'agent01' } };
    assert.equal(s.matchesUser(e, 'agent01'), true);
    assert.equal(s.matchesUser(e, 'agent02'), false);
    assert.equal(s.matchesUser(e, null), true);
    assert.equal(s.matchesUser({ event_tags: {} }, ''), true);
});
