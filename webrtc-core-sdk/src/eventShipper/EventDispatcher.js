/**
 * Background dispatcher for shipping events.
 *
 * VST-2809 / VST-2810: sends only with a metrics token (Bearer) and an
 * endpoint; follows the server's ctl (interval, size limits, event groups,
 * lifetime) and its replies (401 wait for a new token, 403 stop, 429 pause,
 * 413 halve the batch, 400/422 drop the batch, other errors back off with
 * jitter).
 */
// A POST that gets no reply is aborted after this long, so a hung request
// can't hold inFlight and stop every later cycle
export const SEND_TIMEOUT_MS = 30000;

// Tabs of one origin share the IndexedDB store. Only the tab holding this
// Web Lock sends in a cycle, so the same pending rows aren't posted twice.
export const DISPATCH_LOCK_NAME = 'exotel-webrtc-metrics-dispatch';

function webLocks() {
    return typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function'
        ? navigator.locks
        : null;
}

export class EventDispatcher {
    constructor(eventShipper) {
        this.eventShipper = eventShipper;
        this.timerId = null;
        this.isRunning = false;
        // Bumped by start() and stop(): a timer or cycle from before a
        // stop()/start() pair must not arm a second chain of timers
        this.generation = 0;
        this.inFlight = false;
        this.sendTimeoutMs = SEND_TIMEOUT_MS;
    }

    get control() {
        return this.eventShipper.control;
    }

    /**
     * Start dispatcher. The interval is read each time the timer is armed,
     * and reschedule() re-arms a pending timer when a new token changes it.
     */
    start() {
        if (this.isRunning) {
            return;
        }
        this.isRunning = true;
        this.generation++;
        this.scheduleNext();
        console.log(`EventDispatcher: started for account_sid="${this.eventShipper.accountSid || '(empty)'}"`);
    }

    scheduleNext() {
        if (!this.isRunning) return;
        const intervalMs = this.control.intervalMs();
        this.armTimer(intervalMs, intervalMs);
    }

    armTimer(delayMs, intervalMs) {
        const generation = this.generation;
        this.armedAt = this.control.now();
        this.armedIntervalMs = intervalMs;
        this.timerId = setTimeout(async () => {
            if (generation !== this.generation) return;
            this.timerId = null;
            await this.dispatchCycle();
            if (generation === this.generation) this.scheduleNext();
        }, delayMs);
    }

    /**
     * VST-2948: a new token can change ctl.int. Re-arm the pending timer so
     * the next send is due one new interval after the last one was armed
     * (now, if that has passed). Same interval: the timer is left alone, so a
     * register refresh shorter than the interval can't keep pushing it back.
     * During a cycle there is no pending timer; the cycle arms the next one
     * with the new interval itself.
     */
    reschedule() {
        if (!this.isRunning || !this.timerId) return;
        const intervalMs = this.control.intervalMs();
        if (intervalMs === this.armedIntervalMs) return;
        clearTimeout(this.timerId);
        this.timerId = null;
        const delayMs = Math.max(0, this.armedAt + intervalMs - this.control.now());
        this.armTimer(delayMs, intervalMs);
    }

    /**
     * Stop dispatcher
     */
    stop() {
        if (this.timerId) {
            clearTimeout(this.timerId);
            this.timerId = null;
        }
        this.isRunning = false;
        this.generation++;
        console.log(`EventDispatcher: stopped for account_sid="${this.eventShipper?.accountSid || '(empty)'}"`);
    }

    /**
     * Dispatch cycle
     * @returns {Promise<void>}
     */
    async dispatchCycle() {
        if (this.inFlight) return;
        this.inFlight = true;
        try {
            const locks = webLocks();
            if (!locks) {
                await this.runCycle();
                return;
            }
            // ifAvailable: if another tab is sending, skip this cycle; its
            // rows are deleted on 2xx, the rest wait for the next cycle
            await locks.request(DISPATCH_LOCK_NAME, { ifAvailable: true }, async (lock) => {
                if (!lock) {
                    console.debug('EventDispatcher: another tab is sending, skipping this cycle');
                    return;
                }
                await this.runCycle();
            });
        } catch (error) {
            console.error('Dispatch cycle error:', error);
        } finally {
            this.inFlight = false;
        }
    }

    /**
     * One send: purge expired, check the gate, fetch, aggregate, POST
     * @returns {Promise<void>}
     */
    async runCycle() {
        const storage = this.eventShipper.eventStorage;
        const control = this.control;

        // Unsent events older than ctl.life are dropped, whether or not we can send
        await storage.purgeOlderThan(control.lifeMs());

        const gate = control.canDispatch();
        if (!gate.ok) {
            console.log(`EventDispatcher: holding events (${gate.reason})`);
            return;
        }

        const accountSid = this.eventShipper.accountSid || '';
        // Only this subscriber's events go out with this subscriber's token
        const userName = (this.eventShipper.eventTags && this.eventShipper.eventTags.user_name) || '';
        const pending = await storage.fetchPendingEvents(control.maxEvents(), null, accountSid, userName);
        if (pending.length === 0) {
            return;
        }

        // Events of groups the server turned off are not sent
        const events = [];
        for (const event of pending) {
            if (control.isEventAllowed(event.event_type)) {
                events.push(event);
            } else {
                await storage.deleteEvent(event.id);
            }
        }
        if (events.length === 0) {
            return;
        }

        let aggregatedEvents = this.aggregateRegistrationEvents(events);
        aggregatedEvents = this.aggregateWebSocketEvents(aggregatedEvents);
        aggregatedEvents = this.aggregateRTPStats(aggregatedEvents);
        aggregatedEvents = this.aggregateWebRTCConnectionState(aggregatedEvents);
        aggregatedEvents = this.aggregatePerformanceMetrics(aggregatedEvents);

        const batch = this.fitToLimits(aggregatedEvents, control.maxEvents(), control.maxBytes());
        await this.processBatch(batch);
    }

    /**
     * Keep at most maxEvents events and maxBytes of JSON body, whichever is
     * hit first. Events left out stay stored for the next cycle.
     */
    fitToLimits(events, maxEvents, maxBytes) {
        const batch = events.slice(0, maxEvents);
        while (batch.length > 1 && this.bodySize(batch) > maxBytes) {
            batch.pop();
        }
        return batch;
    }

    bodySize(events) {
        const body = this.buildBody(events);
        return typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(body).length : body.length;
    }

    buildBody(events) {
        return JSON.stringify({
            events: events.map(e => ({
                event_type: e.event_type,
                event_data: e.event_data,
                event_tags: e.event_tags,
                timestamp: e.timestamp
            }))
        });
    }

    /**
     * Storage IDs behind an event: aggregated events carry originalEventIds
     */
    storageIds(events) {
        const ids = [];
        for (const event of events) {
            if (Array.isArray(event.originalEventIds)) {
                ids.push(...event.originalEventIds);
            } else if (event.id) {
                ids.push(event.id);
            }
        }
        return ids;
    }

    /**
     * Aggregate registration events by all tags
     * Other events are returned as-is
     * @param {Array} events - Array of events
     * @returns {Array} - Array with aggregated registration events and other events
     */
    aggregateRegistrationEvents(events) {
        const registrationEvents = [];
        const otherEvents = [];

        // Separate registration events from other events
        for (const event of events) {
            if (event.event_type === 'registration_success' || event.event_type === 'registration_failure') {
                registrationEvents.push(event);
            } else {
                otherEvents.push(event);
            }
        }

        // If no registration events, return all events as-is
        if (registrationEvents.length === 0) {
            return events;
        }

        // Aggregate registration events by tags
        const aggregatedMap = new Map();

        for (const event of registrationEvents) {
            // Create a key from all event_tags (sorted for consistency)
            const tagsKey = this.createTagsKey(event.event_tags);
            
            if (!aggregatedMap.has(tagsKey)) {
                aggregatedMap.set(tagsKey, {
                    event_type: event.event_type,
                    event_tags: { ...event.event_tags },
                    event_data: { ...event.event_data },
                    timestamp: event.timestamp, // Use earliest timestamp
                    originalEventIds: [event.id] // Track original event IDs for deletion
                });
            } else {
                const aggregated = aggregatedMap.get(tagsKey);
                
                // Aggregate event_data
                for (const key in event.event_data) {
                    if (event.event_data.hasOwnProperty(key)) {
                        const value = event.event_data[key];
                        if (typeof value === 'number') {
                            // Sum numeric values (like registration_success count)
                            aggregated.event_data[key] = (aggregated.event_data[key] || 0) + value;
                        } else if (key === 'registration_duration' && typeof value === 'number') {
                            // For duration, we'll keep the average (or could keep min/max)
                            // For now, sum them and we can divide by count later if needed
                            aggregated.event_data[key] = (aggregated.event_data[key] || 0) + value;
                        } else {
                            // For other fields, keep the first value
                            if (!aggregated.event_data[key]) {
                                aggregated.event_data[key] = value;
                            }
                        }
                    }
                }
                
                // Update timestamp to earliest
                if (event.timestamp < aggregated.timestamp) {
                    aggregated.timestamp = event.timestamp;
                }
                
                // Track original event IDs
                aggregated.originalEventIds.push(event.id);
            }
        }

        // Convert aggregated map to array
        const aggregatedRegistrationEvents = Array.from(aggregatedMap.values());
        
        console.log(`EventDispatcher: Aggregated ${registrationEvents.length} registration events into ${aggregatedRegistrationEvents.length} aggregated events`);

        // Combine aggregated registration events with other events
        return [...aggregatedRegistrationEvents, ...otherEvents];
    }

    /**
     * Create a consistent key from specified event tags for grouping
     * Only uses the specified tags: sdk_version, browser_name, browser_version, os_name, os_version,
     * account_sid, user_name, host_server, domain, document_id, sdk_object_id
     * @param {Object} tags - Event tags object
     * @returns {string} - Key string
     */
    createTagsKey(tags) {
        if (!tags || typeof tags !== 'object') {
            return '{}';
        }
        
        // Only use specified tags for aggregation
        const specifiedTags = [
            'sdk_version',
            'browser_name',
            'browser_version',
            'os_name',
            'os_version',
            'account_sid',
            'user_name',
            'host_server',
            'domain',
            'document_id',
            'sdk_object_id'
        ];
        
        // Create key from specified tags only (sorted for consistency)
        const keyParts = specifiedTags
            .filter(key => tags.hasOwnProperty(key))
            .sort()
            .map(key => `${key}:${tags[key]}`);
        
        return keyParts.join('|');
    }

    /**
     * Aggregate RTP stats events by tags and call_id/call_sid
     * Calculates average values for rtt, jitter, packet_loss_percentage
     * @param {Array} events - Array of events
     * @returns {Array} - Array with aggregated RTP stats and other events
     */
    aggregateRTPStats(events) {
        const rtpStatsEvents = [];
        const otherEvents = [];

        // Separate RTP stats events from other events
        for (const event of events) {
            if (event.event_type === 'rtp_stats') {
                rtpStatsEvents.push(event);
            } else {
                otherEvents.push(event);
            }
        }

        // If no RTP stats events, return all events as-is
        if (rtpStatsEvents.length === 0) {
            return events;
        }

        // Aggregate RTP stats by tags and call_id/call_sid
        const aggregatedMap = new Map();

        for (const event of rtpStatsEvents) {
            // Create key from tags and call_id/call_sid
            const tagsKey = this.createTagsKey(event.event_tags);
            const callId = event.event_tags?.call_id || event.event_data?.call_id || 'unknown';
            const callSid = event.event_tags?.call_sid || event.event_data?.call_sid || 'unknown';
            const aggregationKey = `${tagsKey}|call_id:${callId}|call_sid:${callSid}`;
            
            if (!aggregatedMap.has(aggregationKey)) {
                aggregatedMap.set(aggregationKey, {
                    event_type: event.event_type,
                    event_tags: { ...event.event_tags },
                    event_data: {
                        rtt: event.event_data.rtt || 0,
                        jitter: event.event_data.jitter || 0,
                        packet_loss_percentage: event.event_data.packet_loss_percentage || 0
                    },
                    timestamp: event.timestamp, // Use earliest timestamp
                    originalEventIds: [event.id],
                    _count: 1, // Track count for average calculation
                    _sums: {
                        rtt: event.event_data.rtt || 0,
                        jitter: event.event_data.jitter || 0,
                        packet_loss_percentage: event.event_data.packet_loss_percentage || 0
                    }
                });
            } else {
                const aggregated = aggregatedMap.get(aggregationKey);
                
                // Accumulate sums for average calculation
                aggregated._sums.rtt += (event.event_data.rtt || 0);
                aggregated._sums.jitter += (event.event_data.jitter || 0);
                aggregated._sums.packet_loss_percentage += (event.event_data.packet_loss_percentage || 0);
                aggregated._count++;
                
                // Calculate averages
                aggregated.event_data.rtt = Math.round((aggregated._sums.rtt / aggregated._count) * 100) / 100;
                aggregated.event_data.jitter = Math.round((aggregated._sums.jitter / aggregated._count) * 100) / 100;
                aggregated.event_data.packet_loss_percentage = Math.round((aggregated._sums.packet_loss_percentage / aggregated._count) * 100) / 100;
                
                // Update timestamp to earliest
                if (event.timestamp < aggregated.timestamp) {
                    aggregated.timestamp = event.timestamp;
                }
                
                // Track original event IDs
                aggregated.originalEventIds.push(event.id);
            }
        }

        // Convert aggregated map to array and remove internal fields
        const aggregatedRTPStatsEvents = Array.from(aggregatedMap.values()).map(event => {
            delete event._count;
            delete event._sums;
            return event;
        });
        
        console.log(`EventDispatcher: Aggregated ${rtpStatsEvents.length} rtp_stats events into ${aggregatedRTPStatsEvents.length} aggregated events`);

        // Combine aggregated RTP stats with other events
        return [...aggregatedRTPStatsEvents, ...otherEvents];
    }

    /**
     * Aggregate performance metrics events per batch
     * Calculates average memory_usage across ALL performance_metrics events in the batch
     * @param {Array} events - Array of events
     * @returns {Array} - Array with aggregated performance metrics and other events
     */
    aggregatePerformanceMetrics(events) {
        const performanceEvents = [];
        const otherEvents = [];

        // Separate performance metrics events from other events
        for (const event of events) {
            if (event.event_type === 'performance_metrics') {
                performanceEvents.push(event);
            } else {
                otherEvents.push(event);
            }
        }

        // If no performance metrics events, return all events as-is
        if (performanceEvents.length === 0) {
            return events;
        }

        // Aggregate ALL performance metrics in the batch into a single event with average memory_usage
        let totalMemoryUsage = 0;
        let totalCpuUsage = 0;
        let count = 0;
        let earliestTimestamp = null;
        const originalEventIds = [];

        for (const event of performanceEvents) {
            if (event.event_data.memory_usage) {
                totalMemoryUsage += event.event_data.memory_usage;
            }
            if (event.event_data.cpu_usage) {
                totalCpuUsage += event.event_data.cpu_usage;
            }
            count++;
            
            if (!earliestTimestamp || event.timestamp < earliestTimestamp) {
                earliestTimestamp = event.timestamp;
            }
            
            originalEventIds.push(event.id);
        }

        // Create a single aggregated performance metrics event
        // Use tags from the first event (they should be similar across the batch)
        const aggregatedEvent = {
            event_type: 'performance_metrics',
            event_tags: { ...performanceEvents[0].event_tags },
            event_data: {
                memory_usage: count > 0 ? Math.round(totalMemoryUsage / count) : 0,
                cpu_usage: count > 0 ? (totalCpuUsage / count) : 0
            },
            timestamp: earliestTimestamp,
            originalEventIds: originalEventIds
        };
        
        console.log(`EventDispatcher: Aggregated ${performanceEvents.length} performance_metrics events into 1 aggregated event with average memory_usage: ${aggregatedEvent.event_data.memory_usage}`);

        // Combine aggregated performance metrics with other events
        return [aggregatedEvent, ...otherEvents];
    }

    /**
     * Aggregate WebRTC connection state events by tags and call_id/call_sid
     * Calculates average or keeps latest state per call
     * @param {Array} events - Array of events
     * @returns {Array} - Array with aggregated WebRTC connection state and other events
     */
    aggregateWebRTCConnectionState(events) {
        const webrtcStateEvents = [];
        const otherEvents = [];

        // Separate WebRTC connection state events from other events
        for (const event of events) {
            if (event.event_type === 'webrtc_connection_state') {
                webrtcStateEvents.push(event);
            } else {
                otherEvents.push(event);
            }
        }

        // If no WebRTC connection state events, return all events as-is
        if (webrtcStateEvents.length === 0) {
            return events;
        }

        // Aggregate WebRTC connection state by tags and call_id/call_sid
        const aggregatedMap = new Map();

        for (const event of webrtcStateEvents) {
            // Create key from tags and call_id/call_sid
            const tagsKey = this.createTagsKey(event.event_tags);
            const callId = event.event_tags?.call_id || 'unknown';
            const callSid = event.event_tags?.call_sid || 'unknown';
            const aggregationKey = `${tagsKey}|call_id:${callId}|call_sid:${callSid}`;
            
            if (!aggregatedMap.has(aggregationKey)) {
                aggregatedMap.set(aggregationKey, {
                    event_type: event.event_type,
                    event_tags: { ...event.event_tags },
                    event_data: { ...event.event_data },
                    timestamp: event.timestamp, // Use earliest timestamp
                    originalEventIds: [event.id]
                });
            } else {
                const aggregated = aggregatedMap.get(aggregationKey);
                
                // For connection state, keep the latest state (most recent)
                // Update event_data with latest state
                aggregated.event_data = { ...event.event_data };
                
                // Update timestamp to latest (most recent state)
                if (event.timestamp > aggregated.timestamp) {
                    aggregated.timestamp = event.timestamp;
                }
                
                // Track original event IDs
                aggregated.originalEventIds.push(event.id);
            }
        }

        // Convert aggregated map to array
        const aggregatedWebRTCStateEvents = Array.from(aggregatedMap.values());
        
        console.log(`EventDispatcher: Aggregated ${webrtcStateEvents.length} webrtc_connection_state events into ${aggregatedWebRTCStateEvents.length} aggregated events`);

        // Combine aggregated WebRTC connection state with other events
        return [...aggregatedWebRTCStateEvents, ...otherEvents];
    }

    /**
     * Aggregate WebSocket events by tags
     * Sums websocket_connected_number and websocket_failure counts
     * @param {Array} events - Array of events
     * @returns {Array} - Array with aggregated WebSocket events and other events
     */
    aggregateWebSocketEvents(events) {
        const websocketEvents = [];
        const otherEvents = [];

        // Separate WebSocket events from other events
        for (const event of events) {
            if (event.event_type === 'websocket_connected' || event.event_type === 'websocket_failure') {
                websocketEvents.push(event);
            } else {
                otherEvents.push(event);
            }
        }

        // If no WebSocket events, return all events as-is
        if (websocketEvents.length === 0) {
            return events;
        }

        // Aggregate WebSocket events by tags
        const aggregatedMap = new Map();

        for (const event of websocketEvents) {
            // Create key from tags
            const tagsKey = this.createTagsKey(event.event_tags);
            const eventType = event.event_type; // 'websocket_connected' or 'websocket_failure'
            const aggregationKey = `${tagsKey}|${eventType}`;
            
            if (!aggregatedMap.has(aggregationKey)) {
                aggregatedMap.set(aggregationKey, {
                    event_type: event.event_type,
                    event_tags: { ...event.event_tags },
                    event_data: { ...event.event_data },
                    timestamp: event.timestamp, // Use earliest timestamp
                    originalEventIds: [event.id]
                });
            } else {
                const aggregated = aggregatedMap.get(aggregationKey);
                
                // Aggregate event_data (sum numeric values)
                for (const key in event.event_data) {
                    if (event.event_data.hasOwnProperty(key)) {
                        const value = event.event_data[key];
                        if (typeof value === 'number') {
                            // Sum numeric values (like websocket_connected_number)
                            aggregated.event_data[key] = (aggregated.event_data[key] || 0) + value;
                        } else {
                            // For other fields, keep the first value
                            if (!aggregated.event_data[key]) {
                                aggregated.event_data[key] = value;
                            }
                        }
                    }
                }
                
                // Update timestamp to earliest
                if (event.timestamp < aggregated.timestamp) {
                    aggregated.timestamp = event.timestamp;
                }
                
                // Track original event IDs
                aggregated.originalEventIds.push(event.id);
            }
        }

        // Convert aggregated map to array
        const aggregatedWebSocketEvents = Array.from(aggregatedMap.values());
        
        console.log(`EventDispatcher: Aggregated ${websocketEvents.length} websocket events into ${aggregatedWebSocketEvents.length} aggregated events`);

        // Combine aggregated WebSocket events with other events
        return [...aggregatedWebSocketEvents, ...otherEvents];
    }

    /**
     * Send a batch and act on the reply
     * @param {Array} events - Array of events
     * @returns {Promise<void>}
     */
    async processBatch(events) {
        const control = this.control;
        const storage = this.eventShipper.eventStorage;
        const ids = this.storageIds(events);

        // The token and endpoint can change while this cycle awaits storage;
        // send with the current ones, and keep them to check the reply against
        const token = control.token;
        const url = control.endpoint();
        if (!token || !url) {
            console.log('EventDispatcher: holding events (no token or endpoint at send time)');
            return;
        }

        let response;
        let body;
        const abort = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = abort ? setTimeout(() => abort.abort(), this.sendTimeoutMs) : null;
        try {
            response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: this.buildBody(events),
                signal: abort ? abort.signal : undefined
            });
            body = await this.readJson(response);
        } catch (error) {
            const delay = control.onFailure();
            const why = error && error.name === 'AbortError' ? 'timed out' : 'failed';
            console.warn(`EventDispatcher: send ${why}, retrying in ${delay} ms`);
            return;
        } finally {
            if (timer) clearTimeout(timer);
        }

        // A new token arrived during the POST: a 401, 403 or ctl in this reply
        // is about the old token and must not override the new one
        const stale = control.token !== token;

        if (response.ok) {
            for (const id of ids) {
                await storage.deleteEvent(id);
            }
            control.onSuccess(stale ? null : body);
            return;
        }

        switch (response.status) {
            case 401:
                // Keep the events; the next REGISTER brings a new token
                if (stale) {
                    console.warn('EventDispatcher: old token rejected; sending with the new one next cycle');
                    return;
                }
                control.onUnauthorized();
                console.warn('EventDispatcher: token rejected, waiting for the next registration');
                return;
            case 403:
                if (body && body.enabled === false) {
                    if (stale) return;
                    control.onDisabled();
                    console.warn('EventDispatcher: metrics disabled by the server');
                    return;
                }
                break;
            case 429:
                control.onRateLimited(response.headers.get('Retry-After'), body);
                console.warn('EventDispatcher: rate limited by the server, pausing');
                return;
            case 413:
                if (control.onTooLarge(events.length)) {
                    console.warn('EventDispatcher: batch too large, halving the next batch');
                } else {
                    // A single event over the server limit can never be sent
                    for (const id of ids) {
                        await storage.deleteEvent(id);
                    }
                    console.warn('EventDispatcher: dropped one event larger than the server limit');
                }
                return;
            case 400:
            case 422:
                // The server can't read this batch, so sending it again would
                // fail the same way and hold back every newer event
                for (const id of ids) {
                    await storage.deleteEvent(id);
                }
                console.warn(`EventDispatcher: server rejected the batch (${response.status}), dropped ${ids.length} events`);
                return;
            default:
                break;
        }

        for (const id of ids) {
            await storage.incrementRetryCount(id);
        }
        const delay = control.onFailure();
        console.warn(`EventDispatcher: server error ${response.status}, retrying in ${delay} ms`);
    }

    async readJson(response) {
        try {
            return await response.json();
        } catch (e) {
            return null;
        }
    }
}
