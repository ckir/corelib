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
const MAX_REDIRECTS = 10;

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
		let request = new Request(input, init);
		for (let hop = 0; ; hop++) {
			const blocked = checkProxyTarget(request.url, guard);
			if (blocked) return refuse(blocked);

			// Keep a copy: sending consumes the body, and a 307/308 has to send it again.
			const spare = request.clone();
			const response = await fetch(request, { redirect: "manual" });
			const location = response.headers.get("location");
			if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
				return response;
			}
			await response.body?.cancel();
			if (hop >= MAX_REDIRECTS) return refuse("Too many redirects");

			let next: URL;
			try {
				next = new URL(location, spare.url);
			} catch {
				return refuse("Invalid redirect target");
			}
			const toGet =
				(response.status === 303 && spare.method !== "HEAD") ||
				([301, 302].includes(response.status) && spare.method === "POST");
			const method = toGet ? "GET" : spare.method;
			const headers = new Headers(spare.headers);
			if (next.origin !== new URL(spare.url).origin) {
				headers.delete("authorization");
				headers.delete("cookie");
			}
			if (toGet) headers.delete("content-type");
			const hasBody = !toGet && method !== "GET" && method !== "HEAD";
			request = new Request(next, {
				method,
				headers,
				...(hasBody ? { body: await spare.arrayBuffer() } : {}),
				signal: spare.signal,
			});
		}
	};
}
