/**
 * VST-2809 / VST-2810: metrics token and server controls.
 *
 * The core proxy returns a signed token on every REGISTER 200 OK
 * (X-EXO-MTOKEN). The SDK never verifies it; it only reads `exp` and `ctl`
 * from the payload and sends the token back as a Bearer token. The token is
 * kept in memory only.
 *
 * ctl fields (all optional, a missing field uses the default):
 *   on   1/0      metrics on or off
 *   ev   bitmask  event groups to collect and send (see EVENT_GROUPS)
 *   int  seconds  send interval
 *   life seconds  how long unsent events are kept
 *   maxb bytes    max POST body size
 *   maxn count    max events per POST
 *   ep   url      metrics base URL; the only source of the endpoint (no URL, no sending)
 */
import { EVENT_TYPES } from './constants/EventTypes.js';

// A server pause (429) never lasts longer than this, whatever it asks for
export const MAX_PAUSE_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_CTL = Object.freeze({
    on: 1,
    ev: 63,
    int: 60,
    life: 7200,
    maxb: 262144,
    maxn: 200,
    ep: null
});

// One place that maps each event type to its ctl.ev group bit
export const EVENT_GROUPS = Object.freeze({
    REGISTRATION: 1,
    WEBSOCKET: 2,
    CALL: 4,
    RTP_STATS: 8,
    PERFORMANCE: 16,
    CONNECTION_STATE: 32
});

export const EVENT_GROUP_BY_TYPE = Object.freeze({
    [EVENT_TYPES.SDK_INIT]: EVENT_GROUPS.REGISTRATION,
    [EVENT_TYPES.REGISTRATION_SUCCESS]: EVENT_GROUPS.REGISTRATION,
    [EVENT_TYPES.REGISTRATION_FAILURE]: EVENT_GROUPS.REGISTRATION,
    [EVENT_TYPES.WEBSOCKET_CONNECTED]: EVENT_GROUPS.WEBSOCKET,
    [EVENT_TYPES.WEBSOCKET_FAILURE]: EVENT_GROUPS.WEBSOCKET,
    [EVENT_TYPES.CALL_START]: EVENT_GROUPS.CALL,
    [EVENT_TYPES.CALL_CONNECTED]: EVENT_GROUPS.CALL,
    [EVENT_TYPES.CALL_ENDED]: EVENT_GROUPS.CALL,
    [EVENT_TYPES.RTP_STATS]: EVENT_GROUPS.RTP_STATS,
    [EVENT_TYPES.PERFORMANCE_METRICS]: EVENT_GROUPS.PERFORMANCE,
    [EVENT_TYPES.WEBRTC_CONNECTION_STATE]: EVENT_GROUPS.CONNECTION_STATE
});

const EVENTS_PATH = '/api/v1/events';
const BACKOFF_BASE_MS = 5000;
const BACKOFF_CAP_MS = 300000;

function base64UrlDecode(segment) {
    let b64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    if (typeof atob === 'function') {
        const binary = atob(b64);
        const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
        return new TextDecoder().decode(bytes);
    }
    // Node (tests only)
    return Buffer.from(b64, 'base64').toString('utf8');
}

/**
 * Read a token's payload without verifying it. Returns null if malformed.
 */
export function decodeTokenPayload(token) {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
        const payload = JSON.parse(base64UrlDecode(parts[1]));
        return payload && typeof payload === 'object' ? payload : null;
    } catch (e) {
        return null;
    }
}

function positiveNumber(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Merge a ctl object over base (the defaults unless given), ignoring invalid
 * values. A field that is missing or invalid keeps base's value.
 */
export function normalizeCtl(raw, base = DEFAULT_CTL) {
    const ctl = { ...base };
    if (!raw || typeof raw !== 'object') return ctl;
    if (raw.on === 0 || raw.on === 1 || raw.on === false || raw.on === true) {
        ctl.on = raw.on ? 1 : 0;
    }
    if (Number.isInteger(raw.ev) && raw.ev >= 0 && raw.ev <= 63) ctl.ev = raw.ev;
    ctl.int = positiveNumber(raw.int, base.int);
    ctl.life = positiveNumber(raw.life, base.life);
    ctl.maxb = positiveNumber(raw.maxb, base.maxb);
    ctl.maxn = Math.floor(positiveNumber(raw.maxn, base.maxn));
    if (typeof raw.ep === 'string' && /^https?:\/\//i.test(raw.ep)) ctl.ep = raw.ep;
    return ctl;
}

function eventsUrl(base) {
    if (!base) return null;
    const trimmed = base.replace(/\/+$/, '');
    return trimmed.endsWith(EVENTS_PATH) ? trimmed : trimmed + EVENTS_PATH;
}

export class MetricsControl {
    constructor(options = {}) {
        this.now = options.now || (() => Date.now());
        this.random = options.random || Math.random;
        this.token = null;           // memory only, never persisted
        this.ctl = { ...DEFAULT_CTL };
        this.authBlocked = false;    // 401: wait for a new token
        this.serverDisabled = false; // 403 enabled:false: wait for a token with on=1
        this.pausedUntil = 0;        // 429: ms timestamp
        this.failures = 0;           // other errors: backoff
        this.nextRetryAt = 0;
        this.batchFactor = 1;        // 413: halve the batch
    }

    /**
     * A new token from a REGISTER 200 OK. Clears a 401 block, re-enables
     * after a 403 if the token says on=1, and applies its ctl.
     */
    setToken(token) {
        if (typeof token !== 'string' || !token) return;
        this.token = token;
        this.authBlocked = false;
        const payload = decodeTokenPayload(token);
        if (payload) {
            this.applyCtl(payload.ctl);
        }
        if (this.ctl.on === 1) {
            this.serverDisabled = false;
        }
    }

    clearToken() {
        this.token = null;
    }

    // A token's ctl is the full set: it replaces the current one over the
    // defaults. A reply's ctl (onSuccess) may be partial: it is merged over
    // the current ctl, so fields it leaves out keep their values (VST-2949).
    applyCtl(raw, base = DEFAULT_CTL) {
        const previousEp = this.ctl.ep;
        this.ctl = normalizeCtl(raw, base);
        if (this.ctl.ep !== previousEp) {
            // A new endpoint starts clean: the old one's backoff, pause and
            // halved batch don't apply to it
            this.failures = 0;
            this.nextRetryAt = 0;
            this.pausedUntil = 0;
            this.batchFactor = 1;
        }
    }

    endpoint() {
        return eventsUrl(this.ctl.ep);
    }

    intervalMs() {
        return this.ctl.int * 1000;
    }

    lifeMs() {
        return this.ctl.life * 1000;
    }

    maxEvents() {
        return Math.max(1, Math.floor(this.ctl.maxn * this.batchFactor));
    }

    maxBytes() {
        return Math.max(1, Math.floor(this.ctl.maxb * this.batchFactor));
    }

    /**
     * Whether an event type may be collected and sent. Unknown types pass.
     */
    isEventAllowed(eventType) {
        if (this.ctl.on !== 1) return false;
        const group = EVENT_GROUP_BY_TYPE[eventType];
        return group === undefined ? true : (this.ctl.ev & group) !== 0;
    }

    /**
     * Whether a POST may be sent now; reason is for logs.
     */
    canDispatch() {
        const now = this.now();
        if (this.ctl.on !== 1) return { ok: false, reason: 'disabled_by_ctl' };
        if (this.serverDisabled) return { ok: false, reason: 'disabled_by_server' };
        if (!this.endpoint()) return { ok: false, reason: 'no_endpoint' };
        if (!this.token) return { ok: false, reason: 'no_token' };
        if (this.authBlocked) return { ok: false, reason: 'waiting_for_new_token' };
        if (now < this.pausedUntil) return { ok: false, reason: 'paused' };
        if (now < this.nextRetryAt) return { ok: false, reason: 'backoff' };
        return { ok: true, reason: '' };
    }

    onSuccess(body) {
        this.failures = 0;
        this.nextRetryAt = 0;
        this.batchFactor = 1;
        if (body && typeof body.ctl === 'object' && body.ctl !== null) {
            this.applyCtl(body.ctl, this.ctl);
        }
    }

    onUnauthorized() {
        this.authBlocked = true;
    }

    onDisabled() {
        this.serverDisabled = true;
    }

    /**
     * 429: pause until Retry-After (seconds or HTTP date) or body.pause_until
     * (unix seconds). Falls back to backoff when neither is usable.
     */
    onRateLimited(retryAfter, body) {
        const now = this.now();
        let until = 0;
        if (retryAfter !== null && retryAfter !== undefined && retryAfter !== '') {
            const seconds = Number(retryAfter);
            if (Number.isFinite(seconds)) {
                until = now + seconds * 1000;
            } else {
                const date = Date.parse(retryAfter);
                if (Number.isFinite(date)) until = date;
            }
        }
        if (!until && body && Number.isFinite(Number(body.pause_until))) {
            until = Number(body.pause_until) * 1000;
        }
        if (until > now) {
            this.pausedUntil = Math.min(until, now + MAX_PAUSE_MS);
        } else {
            this.onFailure();
        }
    }

    /** 413: halve the batch for the next attempt. Returns false if already one event. */
    onTooLarge(batchLength) {
        if (batchLength <= 1) return false;
        this.batchFactor = Math.max(this.batchFactor / 2, 1 / this.ctl.maxn);
        return true;
    }

    /** Other errors: exponential backoff with jitter, capped at 5 minutes. */
    onFailure() {
        this.failures += 1;
        const base = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (this.failures - 1));
        const delay = Math.round(base * (0.5 + this.random() * 0.5));
        this.nextRetryAt = this.now() + delay;
        return delay;
    }
}
