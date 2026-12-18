// VST-2809: token masking and REGISTER token capture
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maskMetricsToken, readMetricsToken, wrapRegisterForMetricsToken, METRICS_TOKEN_HEADER } from '../src/metricsToken.js';

const TOKEN = 'eyJhbGciOiJFUzI1NiJ9.eyJhY2MiOiJhIn0.c2ln';

test('header name matches the core proxy', () => {
    assert.equal(METRICS_TOKEN_HEADER, 'X-EXO-MTOKEN');
});

test('masks the token in a logged 200 OK and keeps the other headers', () => {
    const msg = `Received WebSocket text message:\r\nSIP/2.0 200 OK\r\nX-EXO-MTOKEN: ${TOKEN}\r\nContent-Length: 0\r\n\r\n`;
    const out = maskMetricsToken(msg);
    assert.ok(!out.includes(TOKEN));
    assert.ok(out.includes('X-EXO-MTOKEN: <redacted>\r\n'));
    assert.ok(out.includes('Content-Length: 0'));
});

test('masking ignores header case and spacing, and every occurrence', () => {
    const out = maskMetricsToken(`x-exo-mtoken:${TOKEN}\nX-Exo-MToken :  ${TOKEN}\n`);
    assert.ok(!out.includes(TOKEN));
    assert.equal(out.split('<redacted>').length, 3);
});

test('masking leaves text without the header and non-strings unchanged', () => {
    assert.equal(maskMetricsToken('REGISTER sip:a@b SIP/2.0'), 'REGISTER sip:a@b SIP/2.0');
    assert.equal(maskMetricsToken(undefined), undefined);
    const obj = {};
    assert.equal(maskMetricsToken(obj), obj);
});

function response(headers) {
    return { message: { getHeader: (name) => headers[name.toLowerCase()] } };
}

test('readMetricsToken trims the header value and returns null when absent', () => {
    assert.equal(readMetricsToken(response({ 'x-exo-mtoken': `  ${TOKEN} ` })), TOKEN);
    assert.equal(readMetricsToken(response({})), null);
    assert.equal(readMetricsToken(null), null);
    assert.equal(readMetricsToken({ message: {} }), null);
});

function fakeRegisterer() {
    const calls = [];
    return {
        calls,
        register(options) {
            calls.push(options);
            return Promise.resolve();
        }
    };
}

test('every register call, including option-less refreshes, reports the accepted response', async () => {
    const r = fakeRegisterer();
    const seen = [];
    wrapRegisterForMetricsToken(r, (res) => seen.push(res));

    await r.register();                       // SIP.js refresh: no options
    r.calls[0].requestDelegate.onAccept('first');
    await r.register({ requestOptions: {} }); // initial register with options
    r.calls[1].requestDelegate.onAccept('second');

    assert.deepEqual(seen, ['first', 'second']);
    assert.deepEqual(r.calls[1].requestOptions, {});
});

test("the caller's own onAccept still runs, after the token capture", () => {
    const r = fakeRegisterer();
    const order = [];
    wrapRegisterForMetricsToken(r, () => order.push('capture'));
    r.register({ requestDelegate: { onAccept: () => order.push('caller'), onReject: () => {} } });
    r.calls[0].requestDelegate.onAccept('res');
    assert.deepEqual(order, ['capture', 'caller']);
    assert.equal(typeof r.calls[0].requestDelegate.onReject, 'function');
});

test('wrapping twice does not report a response twice', () => {
    const r = fakeRegisterer();
    const seen = [];
    wrapRegisterForMetricsToken(r, (res) => seen.push(res));
    wrapRegisterForMetricsToken(r, (res) => seen.push(res));
    r.register();
    r.calls[0].requestDelegate.onAccept('res');
    assert.deepEqual(seen, ['res']);
    assert.equal(wrapRegisterForMetricsToken(null, () => {}), null);
});
