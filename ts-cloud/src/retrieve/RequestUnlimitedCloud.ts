/**
 * @file ts-cloud/src/retrieve/RequestUnlimitedCloud.ts
 * @description Edge-compatible Hono sub-router exposing corelib's RequestUnlimited logic.
 * Purpose: Expose corelib functionality on edge environments via /api/v1/ky.
 * Note: This proxy is transparent for single requests but returns RequestResult for bulk/error scenarios.
 */

import { endPoint } from "@ckirg/corelib";
import { type Context, Hono } from "hono";
import { errorStatus, toContentfulStatus } from "../core/http-status";
import { rejectOversizedBulk } from "../core/limits";
import { guardedFetch, sanitizeProxyOptions } from "../core/proxy-request";
import type { AppEnv } from "../core/types";
import { checkProxyTarget } from "../core/url-guard";

function forwardableHeaders(
	headers?: Record<string, string>,
): Record<string, string> {
	if (!headers) return {};
	const safe: Record<string, string> = {};
	for (const key of ["etag", "cache-control", "last-modified"]) {
		if (headers[key]) safe[key] = headers[key];
	}
	return safe;
}

/**
 * Hono router for generic HTTP proxying via RequestUnlimited.
 * Mounted at /api/v1/ky in the main application.
 */
export const kyRouter = new Hono<AppEnv>();

/**
 * Middleware to inject a child logger for general HTTP proxying.
 */
kyRouter.use("*", async (c, next) => {
	const parentLogger = c.get("logger");
	if (parentLogger?.child) {
		const kyLogger = parentLogger.child({ section: "RequestUnlimitedCloud" });
		c.set("logger", kyLogger);
	}
	await next();
});

/**
 * POST /
 * Receives a request containing parameters for RequestUnlimited.
 * Supports both single 'url' and bulk 'endPoints' arrays.
 */
kyRouter.post("/", async (c: Context<AppEnv>): Promise<Response> => {
	try {
		// Shape claimed by the client; each field is still checked at runtime below.
		const body = await c.req
			.json<{ url?: unknown; options?: unknown; endPoints?: unknown }>()
			.catch(() => null);

		if (!body) {
			return c.json(
				{ status: "error", reason: { message: "Missing request body" } },
				400,
			);
		}

		// Scenario 1: Multiple Endpoints (Bulk)
		if (Array.isArray(body.endPoints)) {
			const tooMany = rejectOversizedBulk(c, body.endPoints);
			if (tooMany) return tooMany;
			// Rejected entries carry no `cid`, so this is wider than RequestResult.
			const results = await Promise.all(
				body.endPoints.map(
					async (ep: { url: string; options?: unknown } | null | undefined) => {
						if (!ep?.url) {
							return {
								status: "error",
								reason: { message: "Missing URL in bulk request" },
							};
						}
						const blocked = checkProxyTarget(ep.url);
						if (blocked) {
							return {
								status: "error",
								reason: { message: blocked, status: 400 },
							};
						}
						return await endPoint(ep.url, {
							...sanitizeProxyOptions(ep.options),
							fetch: guardedFetch(),
						});
					},
				),
			);
			return c.json(results, 200);
		}

		// Scenario 2: Single Endpoint
		if (typeof body.url === "string") {
			const blocked = checkProxyTarget(body.url);
			if (blocked) {
				return c.json({ status: "error", reason: { message: blocked } }, 400);
			}
			const result = await endPoint(body.url, {
				...sanitizeProxyOptions(body.options),
				fetch: guardedFetch(),
			});
			if (result.status === "success") {
				const finalStatus = toContentfulStatus(result.value.status);
				const headers = result.value.headers || {};
				const safeHeaders = forwardableHeaders(headers);
				const contentType = headers["content-type"];
				if (
					typeof result.value.body === "string" &&
					contentType &&
					!contentType.includes("json")
				) {
					return c.text(result.value.body, finalStatus, safeHeaders);
				}
				return c.json(result.value.body, finalStatus, safeHeaders);
			}
			return c.json(result, errorStatus(result.reason));
		}

		return c.json(
			{
				status: "error",
				reason: {
					message:
						"Invalid payload. Expected 'url' (string) or 'endPoints' (array).",
				},
			},
			400,
		);
	} catch (error) {
		c.get("logger")?.error("RequestUnlimitedCloud: Internal execution error", {
			error,
		});

		return c.json(
			{
				status: "error",
				reason: { message: "Internal Edge Proxy Error" },
			},
			500,
		);
	}
});

/**
 * GET /
 * Support for proxied requests via query parameter (e.g. ?url=...).
 * Used by RequestProxied.
 */
kyRouter.get("/", async (c: Context<AppEnv>): Promise<Response> => {
	try {
		const url = c.req.query("url");

		if (!url) {
			return c.json(
				{
					status: "error",
					reason: { message: "Missing 'url' query parameter" },
				},
				400,
			);
		}

		const blocked = checkProxyTarget(url);
		if (blocked) {
			return c.json({ status: "error", reason: { message: blocked } }, 400);
		}

		const result = await endPoint(url, { fetch: guardedFetch() });

		if (result.status === "success") {
			const finalStatus = toContentfulStatus(result.value.status);
			return c.json(result.value.body, finalStatus);
		}
		return c.json(result, errorStatus(result.reason));
	} catch (error) {
		c.get("logger")?.error(
			"RequestUnlimitedCloud: Internal execution error (GET)",
			{
				error,
			},
		);

		return c.json(
			{
				status: "error",
				reason: { message: "Internal Edge Proxy Error" },
			},
			500,
		);
	}
});
