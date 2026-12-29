/**
 * @file ts-cloud/src/core/proxy-request.ts
 * @description What a proxy caller may influence about the outbound request.
 */

import type { Options as KyOptions } from "ky";
import { checkProxyTarget, type ProxyTargetOptions } from "./url-guard";

const METHODS = new Set([
	"get",
	"head",
	"post",
	"put",
	"patch",
	"delete",
	"options",
]);
const BLOCKED_HEADERS = new Set([
	"connection",
	"content-length",
	"host",
	"keep-alive",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 50_000;
// Low on purpose: every hop is an outbound request, and ky may retry the whole chain.
const MAX_REDIRECTS = 5;
const BODY_HEADERS = [
	"content-encoding",
	"content-language",
	"content-location",
	"content-type",
];
const CROSS_ORIGIN_HEADERS = new Set([
	"accept",
	"accept-encoding",
	"accept-language",
	"cache-control",
	"content-type",
	"if-modified-since",
	"if-none-match",
	"range",
	"user-agent",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringEntries(
	value: unknown,
	allowed: (v: unknown) => boolean,
): Record<string, string> {
	const out: Record<string, string> = {};
	if (!isRecord(value)) return out;
	for (const [key, v] of Object.entries(value)) {
		if (allowed(v)) out[key] = String(v);
	}
	return out;
}

/**
 * Copies the request fields a caller is allowed to set. This is an allow-list on purpose: ky has options
 * that rewrite the URL (`prefix`, `baseUrl`) or run code (`hooks`, `fetch`), and new versions add more.
 * Anything else, or a value of the wrong type, is dropped.
 */
export function sanitizeProxyOptions(raw: unknown): KyOptions {
	const safe: KyOptions = {};
	if (!isRecord(raw)) return safe;
	const { method, headers, body, json, searchParams, timeout } = raw;

	if (typeof method === "string" && METHODS.has(method.toLowerCase())) {
		safe.method = method.toLowerCase();
	}
	const headerMap = stringEntries(headers, (v) => typeof v === "string");
	for (const name of Object.keys(headerMap)) {
		const lower = name.toLowerCase();
		if (BLOCKED_HEADERS.has(lower) || lower.startsWith("proxy-")) {
			delete headerMap[name];
		}
	}
	if (Object.keys(headerMap).length > 0) safe.headers = headerMap;
	if (typeof body === "string") safe.body = body;
	if (json !== undefined) safe.json = json;
	if (typeof searchParams === "string") {
		safe.searchParams = searchParams;
	} else if (isRecord(searchParams)) {
		safe.searchParams = stringEntries(searchParams, (v) =>
			["string", "number", "boolean"].includes(typeof v),
		);
	}
	if (typeof timeout === "number" && Number.isFinite(timeout)) {
		safe.timeout = Math.min(Math.max(timeout, MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
	}
	return safe;
}

/** A non-retried status, so ky surfaces the reason to the caller instead of trying again. */
function refuse(message: string): Response {
	return new Response(
		JSON.stringify({ status: "error", reason: { message } }),
		{ status: 403, headers: { "content-type": "application/json" } },
	);
}

/**
 * A `fetch` that applies {@link checkProxyTarget} to the URL actually requested and to every redirect hop.
 * The platform's own redirect following would skip that check.
 */
export function guardedFetch(
	guard: ProxyTargetOptions = {},
): NonNullable<KyOptions["fetch"]> {
	return async (input, init) => {
		// Stays referenced for the whole call, so its abort signal (ky's timeout) keeps working.
		const original = new Request(input, init);
		let url = original.url;
		let method = original.method;
		const headers = new Headers(original.headers);
		let body: ArrayBuffer | undefined;

		for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
			// Before `new Request`, which throws (and ky would retry) on a URL with credentials.
			const blocked = checkProxyTarget(url, guard);
			if (blocked) return refuse(blocked);
			// Read once: sending consumes it, and a 307/308 has to send it again.
			if (hop === 0 && original.body) body = await original.arrayBuffer();

			const response = await fetch(
				new Request(url, {
					method,
					headers,
					...(body ? { body } : {}),
					signal: original.signal,
				}),
				{ redirect: "manual" },
			);
			const location = response.headers.get("location");
			if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
				return response;
			}
			await response.body?.cancel();

			let next: URL;
			try {
				next = new URL(location, url);
			} catch {
				return refuse("Invalid redirect target");
			}
			const toGet =
				(response.status === 303 && method !== "HEAD") ||
				([301, 302].includes(response.status) && method === "POST");
			if (toGet) {
				method = "GET";
				body = undefined;
				for (const name of BODY_HEADERS) headers.delete(name);
			}
			if (next.origin !== new URL(url).origin) {
				// An allow-list: credentials travel under names like x-api-key, not only authorization.
				for (const name of [...headers.keys()]) {
					if (!CROSS_ORIGIN_HEADERS.has(name)) headers.delete(name);
				}
			}
			url = next.href;
		}
		return refuse("Too many redirects");
	};
}
