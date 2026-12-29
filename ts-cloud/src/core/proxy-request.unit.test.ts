import { afterEach, describe, expect, it, vi } from "vitest";
import { guardedFetch, sanitizeProxyOptions } from "./proxy-request";

// The two halves of the proxy guard, called directly: the route tests cannot reach every branch.

afterEach(() => vi.unstubAllGlobals());

describe("sanitizeProxyOptions", () => {
	it.each([
		[1, 100],
		[99, 100],
		[100, 100],
		[2000, 2000],
		[50_000, 50_000],
		[50_001, 50_000],
		[-5, 100],
	])("clamps timeout %d to %d", (given, expected) => {
		expect(sanitizeProxyOptions({ timeout: given }).timeout).toBe(expected);
	});

	it.each([false, Number.NaN, Number.POSITIVE_INFINITY, "5000", null])(
		"drops timeout %s",
		(timeout) => {
			expect(sanitizeProxyOptions({ timeout })).not.toHaveProperty("timeout");
		},
	);

	it.each(["GET", "head", "Post", "put", "PATCH", "delete", "options"])(
		"accepts method %s, lower-cased",
		(method) => {
			expect(sanitizeProxyOptions({ method }).method).toBe(
				method.toLowerCase(),
			);
		},
	);

	it.each(["trace", "connect", "propfind", "", 5])(
		"drops method %s",
		(method) => {
			expect(sanitizeProxyOptions({ method })).not.toHaveProperty("method");
		},
	);

	it.each([
		"Connection",
		"Content-Length",
		"Host",
		"Keep-Alive",
		"TE",
		"Trailer",
		"Transfer-Encoding",
		"Upgrade",
		"Proxy-Authorization",
		"proxy-connection",
	])("drops the %s header and keeps the others", (name) => {
		expect(
			sanitizeProxyOptions({ headers: { [name]: "x", "x-ok": "1" } }).headers,
		).toEqual({ "x-ok": "1" });
	});

	it("drops non-string header values", () => {
		expect(
			sanitizeProxyOptions({ headers: { a: 1, b: null, c: "ok" } }).headers,
		).toEqual({ c: "ok" });
	});

	it("copies nothing outside the allow-list", () => {
		expect(
			sanitizeProxyOptions({
				retry: { limit: 100 },
				redirect: "follow",
				throwHttpErrors: false,
				totalTimeout: false,
				fetch: "x",
				hooks: {},
				parseJson: "x",
				prefix: "https://a.example/",
				baseUrl: "https://a.example/",
				signal: null,
				credentials: "include",
			}),
		).toEqual({});
	});

	it("keeps a string searchParams and only primitive object entries", () => {
		expect(sanitizeProxyOptions({ searchParams: "a=1" }).searchParams).toBe(
			"a=1",
		);
		expect(
			sanitizeProxyOptions({
				searchParams: {
					s: "x",
					n: 1,
					b: false,
					u: undefined,
					z: null,
					a: [1],
					o: {},
				},
			}).searchParams,
		).toEqual({ s: "x", n: "1", b: "false" });
	});

	it.each([null, "junk", 5, [1]])("returns nothing for %s", (raw) => {
		expect(sanitizeProxyOptions(raw)).toEqual({});
	});
});

type Hop = [status: number, location?: string];

/** Stubs fetch with one reply per hop, then 200. */
function network(...hops: Hop[]) {
	const seen: Request[] = [];
	vi.stubGlobal("fetch", async (input: Request) => {
		seen.push(input);
		const [status, location] = hops[seen.length - 1] ?? [200];
		return new Response(null, {
			status,
			headers: location ? { location } : {},
		});
	});
	return seen;
}

const START = "https://a.example/start";
const secrets = {
	authorization: "Bearer s",
	cookie: "c=1",
	"x-api-key": "k",
};

function go(init: RequestInit = {}, url = START) {
	// ky's fetch type wants a Request; a URL string works the same here.
	const send = guardedFetch() as unknown as (
		u: string,
		i: RequestInit,
	) => Promise<Response>;
	return send(url, init);
}

describe("guardedFetch", () => {
	it("refuses a blocked first target without fetching", async () => {
		const seen = network();
		const res = await go({}, "http://127.0.0.1/");
		expect(res.status).toBe(403);
		expect(seen).toHaveLength(0);
	});

	it("keeps credentials on a same-origin redirect", async () => {
		const seen = network([302, "/next"]);
		await go({ headers: secrets });
		expect(seen[1]?.headers.get("authorization")).toBe("Bearer s");
		expect(seen[1]?.headers.get("cookie")).toBe("c=1");
		expect(seen[1]?.headers.get("x-api-key")).toBe("k");
	});

	it.each(["http://a.example/", "https://a.example:8443/"])(
		"treats %s as another origin",
		async (location) => {
			const seen = network([302, location]);
			await go({ headers: secrets });
			expect([...(seen[1]?.headers.keys() ?? [])]).toEqual([]);
		},
	);

	it("does not restore credentials on the way back, and resolves relative to the current hop", async () => {
		const seen = network(
			[302, "https://b.example/one/x"],
			[302, "y"],
			[302, START],
		);
		await go({ headers: secrets });
		expect(seen.map((r) => r.url)).toEqual([
			START,
			"https://b.example/one/x",
			"https://b.example/one/y",
			START,
		]);
		expect(seen[3]?.headers.get("authorization")).toBeNull();
	});

	it("checks the second hop too", async () => {
		const seen = network(
			[302, "https://b.example/"],
			[302, "http://127.0.0.1/"],
		);
		expect((await go()).status).toBe(403);
		expect(seen).toHaveLength(2);
	});

	it.each([
		[301, "POST", "GET"],
		[302, "POST", "GET"],
		[303, "PUT", "GET"],
		[303, "DELETE", "GET"],
		[303, "HEAD", "HEAD"],
		[301, "PUT", "PUT"],
		[302, "DELETE", "DELETE"],
		[307, "POST", "POST"],
		[308, "PUT", "PUT"],
	])("after a %d, a %s goes on as %s", async (status, method, expected) => {
		const seen = network([status, "/next"]);
		await go({ method });
		expect(seen[1]?.method).toBe(expected);
	});

	it("drops the body and every body header when a 303 turns into a GET", async () => {
		const seen = network([303, "/next"]);
		await go({
			method: "PUT",
			body: "data",
			headers: {
				"content-type": "text/plain",
				"content-location": "/x",
				"content-encoding": "gzip",
				"content-language": "el",
			},
		});
		expect(seen[1]?.body).toBeNull();
		expect([...(seen[1]?.headers.keys() ?? [])]).toEqual([]);
	});

	it("replays the body over two 307 or 308 hops", async () => {
		const seen = network([307, "/one"], [308, "https://b.example/two"]);
		await go({ method: "POST", body: "data" });
		expect(await seen[2]?.text()).toBe("data");
		expect(seen[2]?.headers.get("content-type")).toContain("text/plain");
	});

	it("replays on the 307 and drops the body on the following 302", async () => {
		const seen = network([307, "/one"], [302, "/two"]);
		await go({ method: "POST", body: "data" });
		expect(await seen[1]?.text()).toBe("data");
		expect(seen[2]?.method).toBe("GET");
		expect(seen[2]?.body).toBeNull();
	});

	it.each<Hop>([[304, "/next"], [302], [200, "/next"]])(
		"returns a %d with location %s untouched",
		async (status, location) => {
			const seen = network(location ? [status, location] : [status]);
			expect((await go()).status).toBe(status);
			expect(seen).toHaveLength(1);
		},
	);

	it("follows five redirects and refuses the sixth", async () => {
		const five: Hop[] = Array.from({ length: 5 }, () => [302, "/again"]);
		const seen = network(...five);
		expect((await go()).status).toBe(200);
		expect(seen).toHaveLength(6);

		network(...five, [302, "/again"]);
		const res = await go();
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({
			reason: { message: "Too many redirects" },
		});
	});

	it("refuses an unparseable location", async () => {
		const seen = network([302, "http://[::1"]);
		const res = await go();
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({
			reason: { message: "Invalid redirect target" },
		});
		expect(seen).toHaveLength(1);
	});

	it("stops mid-chain when the caller aborts", async () => {
		const controller = new AbortController();
		let calls = 0;
		vi.stubGlobal("fetch", async (input: Request) => {
			input.signal.throwIfAborted();
			calls++;
			controller.abort();
			return new Response(null, {
				status: 302,
				headers: { location: "/next" },
			});
		});
		await expect(go({ signal: controller.signal })).rejects.toThrow(/abort/i);
		expect(calls).toBe(1);
	});

	it("cancels the body of a redirect it follows", async () => {
		const cancel = vi.fn();
		let calls = 0;
		vi.stubGlobal("fetch", async () =>
			calls++ === 0
				? new Response(new ReadableStream({ cancel }), {
						status: 302,
						headers: { location: "/next" },
					})
				: new Response(null),
		);
		await go();
		expect(cancel).toHaveBeenCalledOnce();
	});
});
