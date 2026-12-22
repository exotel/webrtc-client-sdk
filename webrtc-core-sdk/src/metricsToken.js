// VST-2809: metrics token helpers. No DOM use, so they can be unit tested under node.

// SIP header that carries the subscriber-metrics token on the REGISTER 200 OK
export const METRICS_TOKEN_HEADER = 'X-EXO-MTOKEN';

const METRICS_TOKEN_RE = /(X-EXO-MTOKEN[ \t]*:[ \t]*)[^\r\n]*/gi;

// Replace the token value in a SIP message or log line with <redacted>.
export function maskMetricsToken(text) {
	if (typeof text !== 'string' || !/x-exo-mtoken/i.test(text)) {
		return text;
	}
	return text.replace(METRICS_TOKEN_RE, '$1<redacted>');
}

// Read the token from a REGISTER 200 OK (SIP.js IncomingResponse). Returns null if absent.
export function readMetricsToken(response) {
	const message = response && response.message;
	if (!message || typeof message.getHeader !== 'function') {
		return null;
	}
	const token = message.getHeader(METRICS_TOKEN_HEADER);
	return token ? token.trim() : null;
}

/**
 * Wrap registerer.register so every accepted REGISTER, including SIP.js's own
 * refreshes, passes its response to onAccepted. Refreshes call
 * this.register() with no options, so the wrapper sits on the instance and
 * adds a requestDelegate.onAccept to every call, keeping any caller's own.
 * Wrapping twice is a no-op.
 */
export function wrapRegisterForMetricsToken(registerer, onAccepted) {
	if (!registerer || registerer.__exoMetricsTokenCapture) {
		return registerer;
	}
	const originalRegister = registerer.register.bind(registerer);
	registerer.register = (options = {}) => {
		const callerDelegate = options.requestDelegate || {};
		return originalRegister({
			...options,
			requestDelegate: {
				...callerDelegate,
				onAccept: (response) => {
					onAccepted(response);
					if (callerDelegate.onAccept) {
						callerDelegate.onAccept(response);
					}
				}
			}
		});
	};
	registerer.__exoMetricsTokenCapture = true;
	return registerer;
}
