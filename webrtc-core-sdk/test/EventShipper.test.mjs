// VST-2809: metrics init must never block or break registration
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventShipper } from '../src/eventShipper/EventShipper.js';
import { BrowserDetector } from '../src/eventShipper/utils/BrowserDetector.js';

function event(type, tags = {}) {
    return { event_type: type, event_data: {}, event_tags: tags, timestamp: 1 };
}

test('a failed init leaves metrics off instead of half-initialised', async () => {
    const shipper = new EventShipper();
    const ok = await shipper.init(null); // throws inside init: no account info
    assert.equal(ok, false);
    assert.equal(shipper.isInitialized, false);
    assert.equal(shipper.initFailed, true);
    assert.equal(shipper.isReady(), false);
    assert.equal(await shipper.storeEvent(event('call_start')), null);
    assert.equal(await shipper.trackEvent('call_start', {}), null);
});

test('events tracked while init runs are held, then stored with the event tags', async () => {
    const shipper = new EventShipper();
    shipper.isInitializing = true;
    assert.equal(shipper.isReady(), true);
    assert.equal(await shipper.storeEvent(event('websocket_connected', { call_id: 'c1' })), null);
    assert.equal(shipper.eventsDuringInit.length, 1);

    const stored = [];
    shipper.eventStorage = { insertEvent: async (e) => { stored.push(e); return 'id1'; } };
    shipper.eventTags = { account_sid: 'acc1', user_name: 'agent01', call_id: 'base' };
    shipper.isInitializing = false;
    shipper.isInitialized = true;
    await shipper.storeEventsHeldDuringInit();

    assert.equal(stored.length, 1);
    assert.deepEqual(stored[0].event_tags, { account_sid: 'acc1', user_name: 'agent01', call_id: 'c1' });
    assert.equal(shipper.eventsDuringInit.length, 0);
});

test('events of groups turned off are not held', async () => {
    const shipper = new EventShipper();
    shipper.isInitializing = true;
    shipper.control.applyCtl({ ev: 1 }); // REGISTRATION only
    await shipper.storeEvent(event('rtp_stats'));
    assert.equal(shipper.eventsDuringInit.length, 0);
});

test('getDocumentId survives blocked sessionStorage', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { get sessionStorage() { throw new Error('SecurityError'); } }
    });
    try {
        assert.match(BrowserDetector.getDocumentId(), /^tab_\d+$/);
    } finally {
        if (original) Object.defineProperty(globalThis, 'window', original);
        else delete globalThis.window;
    }
});
