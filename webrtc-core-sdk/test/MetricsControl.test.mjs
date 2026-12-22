// VST-2809 / VST-2810: token ctl parsing and reply state
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MetricsControl, normalizeCtl, decodeTokenPayload, DEFAULT_CTL, EVENT_GROUPS } from '../src/eventShipper/MetricsControl.js';

function b64url(obj) {
    return Buffer.from(JSON.stringify(obj)).toString('base64url');
}
function token(payload) {
    return `${b64url({ alg: 'ES256', kid: 'k1' })}.${b64url(payload)}.sig`;
}
function control(now = 1_000_000) {
    const clock = { now };
    const c = new MetricsControl({ now: () => clock.now, random: () => 1 });
    return { c, clock };
}
const EP = 'https://voipsdk-metrics.example.com';

test('decodeTokenPayload reads the payload and rejects malformed tokens', () => {
    assert.deepEqual(decodeTokenPayload(token({ acc: 'a', sub: 'u' })), { acc: 'a', sub: 'u' });
    assert.equal(decodeTokenPayload('a.b'), null);
    assert.equal(decodeTokenPayload('a.!!!.c'), null);
    assert.equal(decodeTokenPayload(42), null);
});

test('normalizeCtl keeps valid fields and falls back to defaults for invalid ones', () => {
    assert.deepEqual(normalizeCtl(undefined), { ...DEFAULT_CTL });
    const ctl = normalizeCtl({ on: 0, ev: 5, int: 30, life: 600, maxb: 4096, maxn: 10.7, ep: EP });
    assert.deepEqual(ctl, { on: 0, ev: 5, int: 30, life: 600, maxb: 4096, maxn: 10, ep: EP });
    const bad = normalizeCtl({ on: 2, ev: 64, int: -1, life: 'x', maxb: 0, maxn: null, ep: 'ftp://x' });
    assert.deepEqual(bad, { ...DEFAULT_CTL });
});

test('a token applies its ctl and the events URL is built from ep', () => {
    const { c } = control();
    c.setToken(token({ ctl: { int: 20, ep: EP + '/' } }));
    assert.equal(c.intervalMs(), 20000);
    assert.equal(c.endpoint(), EP + '/api/v1/events');
    assert.equal(c.token.split('.').length, 3);
});

test('canDispatch gives the first blocking reason', () => {
    const { c } = control();
    assert.equal(c.canDispatch().reason, 'no_endpoint');
    c.applyCtl({ ep: EP });
    assert.equal(c.canDispatch().reason, 'no_token');
    c.setToken(token({ ctl: { ep: EP } }));
    assert.deepEqual(c.canDispatch(), { ok: true, reason: '' });
    c.clearToken();
    assert.equal(c.canDispatch().reason, 'no_token');
    c.setToken(token({ ctl: { ep: EP, on: 0 } }));
    assert.equal(c.canDispatch().reason, 'disabled_by_ctl');
});

test('401 waits for a new token; the next token clears it', () => {
    const { c } = control();
    c.setToken(token({ ctl: { ep: EP } }));
    c.onUnauthorized();
    assert.equal(c.canDispatch().reason, 'waiting_for_new_token');
    c.setToken(token({ ctl: { ep: EP } }));
    assert.equal(c.canDispatch().ok, true);
});

test('403 enabled:false stops until a token with on=1', () => {
    const { c } = control();
    c.setToken(token({ ctl: { ep: EP } }));
    c.onDisabled();
    assert.equal(c.canDispatch().reason, 'disabled_by_server');
    c.setToken(token({ ctl: { ep: EP, on: 1 } }));
    assert.equal(c.canDispatch().ok, true);
});

test('429 pauses until Retry-After seconds, an HTTP date or pause_until', () => {
    const { c, clock } = control(1_000_000);
    c.setToken(token({ ctl: { ep: EP } }));
    c.onRateLimited('120', null);
    assert.equal(c.pausedUntil, 1_000_000 + 120_000);
    assert.equal(c.canDispatch().reason, 'paused');
    clock.now += 120_001;
    assert.equal(c.canDispatch().ok, true);

    c.onRateLimited(null, { pause_until: (clock.now + 60_000) / 1000 });
    assert.equal(c.pausedUntil, clock.now + 60_000);

    const date = new Date(clock.now + 30_000).toUTCString();
    c.onRateLimited(date, null);
    assert.ok(c.pausedUntil > clock.now);
});

test('429 without a usable pause backs off instead', () => {
    const { c } = control(1_000_000);
    c.onRateLimited('', { pause_until: 1 });
    assert.equal(c.pausedUntil, 0);
    assert.equal(c.failures, 1);
});

test('413 halves the batch until one event; success restores it', () => {
    const { c } = control();
    c.applyCtl({ maxn: 8, maxb: 1000 });
    assert.equal(c.onTooLarge(8), true);
    assert.equal(c.maxEvents(), 4);
    assert.equal(c.maxBytes(), 500);
    assert.equal(c.onTooLarge(1), false);
    c.onSuccess(null);
    assert.equal(c.maxEvents(), 8);
});

test('other errors back off exponentially, capped at 5 minutes', () => {
    const { c } = control(0);
    const delays = [];
    for (let i = 0; i < 10; i++) delays.push(c.onFailure());
    assert.deepEqual(delays.slice(0, 4), [5000, 10000, 20000, 40000]);
    assert.equal(Math.max(...delays), 300000);
    assert.equal(c.canDispatch().reason !== '', true);
});

test('ev bitmask filters event groups; unknown types pass; on=0 blocks all', () => {
    const { c } = control();
    c.applyCtl({ ev: EVENT_GROUPS.CALL });
    assert.equal(c.isEventAllowed('call_start'), true);
    assert.equal(c.isEventAllowed('rtp_stats'), false);
    assert.equal(c.isEventAllowed('some_new_event'), true);
    c.applyCtl({ on: 0 });
    assert.equal(c.isEventAllowed('call_start'), false);
});

test('a 200 reply can update ctl', () => {
    const { c } = control();
    c.onSuccess({ ctl: { int: 300 } });
    assert.equal(c.intervalMs(), 300000);
});

test('VST-2949: a partial ctl in a 200 reply keeps the other settings', () => {
    const { c } = control();
    c.setToken(token({ ctl: { on: 1, ep: EP, int: 10, life: 600, maxn: 50, ev: 5 } }));
    c.onSuccess({ msg: 'Success', accepted: 1, ctl: { int: 20 } });
    assert.equal(c.intervalMs(), 20000);
    assert.equal(c.endpoint(), EP + '/api/v1/events');
    assert.equal(c.lifeMs(), 600000);
    assert.equal(c.ctl.maxn, 50);
    assert.equal(c.ctl.ev, 5);
    assert.equal(c.canDispatch().ok, true);
    // an invalid field in the reply keeps the current value, not the default
    c.onSuccess({ ctl: { int: -1, ep: 'ftp://x' } });
    assert.equal(c.intervalMs(), 20000);
    assert.equal(c.endpoint(), EP + '/api/v1/events');
});

test('a new token still replaces the whole ctl over the defaults', () => {
    const { c } = control();
    c.setToken(token({ ctl: { on: 1, ep: EP, int: 10, maxn: 50 } }));
    c.setToken(token({ ctl: { on: 1, int: 30 } }));
    assert.equal(c.endpoint(), null);
    assert.equal(c.ctl.maxn, DEFAULT_CTL.maxn);
    assert.equal(c.intervalMs(), 30000);
});

test('a 429 pause is capped at 24 hours', () => {
    const { c, clock } = control();
    c.onRateLimited(String(10 * 24 * 3600), null);
    assert.equal(c.pausedUntil, clock.now + 24 * 3600 * 1000);
    c.onRateLimited(null, { pause_until: 9_999_999_999_999 }); // ms sent as seconds
    assert.equal(c.pausedUntil, clock.now + 24 * 3600 * 1000);
});

test('a new endpoint clears the old endpoint\'s backoff, pause and halved batch', () => {
    const { c } = control();
    c.setToken(token({ ctl: { on: 1, ep: EP, maxn: 100 } }));
    c.onFailure(); c.onFailure();
    c.onRateLimited('60', null);
    c.onTooLarge(100);
    c.setToken(token({ ctl: { on: 1, ep: 'https://other.example.com', maxn: 100 } }));
    assert.equal(c.canDispatch().ok, true);
    assert.equal(c.maxEvents(), 100);
    // same endpoint: the state stays
    c.onRateLimited('60', null);
    c.setToken(token({ ctl: { on: 1, ep: 'https://other.example.com', maxn: 100 } }));
    assert.equal(c.canDispatch().ok, false);
});
