import { afterEach, describe, expect, it, vi } from "vitest";
import { createEdgeLogger } from "./logger";
import { createRouter } from "./router";

// Real router and real endPoint/ky; only the network (global fetch) is replaced.

const TOKEN = "t0ken-t0ken-t0ken";
const EVIL = "http://127.0.0.1:9/probe/?";

type Reply = (req: Request) => Response;
const ok: Reply = () =>
	new Response('{"ok":true}', {
		headers: { "content-type": "application/json" },
	});
const redirect =
	(location: string, status = 302): Reply =>
	() =>
		new Response(null, { status, headers: { location } });

/** Stubs fetch; `replies` are used in order, the last one repeating. */
function network(...replies: Reply[]) {
	const seen: Request[] = [];
	vi.stubGlobal("fetch", async (input: Request, init?: RequestInit) => {
		const req = new Request(input, init);
		const reply = replies[Math.min(seen.length, replies.length - 1)] ?? ok;
		seen.push(req);
		// Without this the platform would follow redirects itself, unchecked.
		expect(req.redirect).toBe("manual");
		return reply(req);
	});
	return seen;
}

function send(path: string, body?: unknown) {
	const app = createRouter(
		createEdgeLogger({ platform: "aws-lambda", section: "test" }),
	);
	return app.request(
		path,
		{
			method: body === undefined ? "GET" : "POST",
			headers: {
				authorization: `Bearer ${TOKEN}`,
				"content-type": "application/json",
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		},
		{ CORELIB_API_TOKEN: TOKEN },
	);
}

const routes = [
	["/api/v1/ky", "https://example.com/x"],
	["/api/v1/markets/nasdaq", "https://api.nasdaq.com/api/x"],
] as const;

afterEach(() => vi.unstubAllGlobals());

describe.each(routes)("%s client options", (path, url) => {
	it.each(["prefix", "prefixUrl", "baseUrl"])(
		"ignores %s, single and bulk",
		async (key) => {
			const seen = network(ok);
			const options = { [key]: EVIL };
			expect((await send(path, { url, options })).status).toBe(200);
			expect((await send(path, { endPoints: [{ url, options }] })).status).toBe(
				200,
			);
			expect(seen.map((r) => r.url)).toEqual([url, url]);
		},
	);

	it("forwards method, headers, json and searchParams", async () => {
		const seen = network(ok);
		await send(path, {
			url,
			options: {
				method: "post",
				headers: { "x-test": "1", host: "evil.test" },
				json: { a: 1 },
				searchParams: { q: "2" },
			},
		});
		expect(seen[0]?.method).toBe("POST");
		expect(seen[0]?.url).toBe(`${url}?q=2`);
		expect(seen[0]?.headers.get("x-test")).toBe("1");
		expect(seen[0]?.headers.get("host")).toBeNull();
		expect(await seen[0]?.json()).toEqual({ a: 1 });
	});

	it("does not turn junk options into a 500", async () => {
		const seen = network(ok);
		const res = await send(path, {
			endPoints: [
				{ url, options: { hooks: { beforeRetry: 123 }, method: null } },
				{ url, options: { headers: "bad", timeout: false, body: 5 } },
				{ url, options: "junk" },
			],
		});
		expect(res.status).toBe(200);
		// A bulk reply is 200 even when every entry failed.
		const results = (await res.json()) as { status: string }[];
		expect(results.map((r) => r.status)).toEqual([
			"success",
			"success",
			"success",
		]);
		expect(seen.map((r) => r.method)).toEqual(["GET", "GET", "GET"]);
		expect(seen.map((r) => r.body)).toEqual([null, null, null]);
	});

	it("guards redirects in bulk requests", async () => {
		const seen = network(redirect("http://10.0.0.1/"), ok);
		const res = await send(path, { endPoints: [{ url }] });
		expect(await res.json()).toMatchObject([{ status: "error" }]);
		expect(seen).toHaveLength(1);
	});
});

describe.each(routes)("%s redirects", (path, url) => {
	it("blocks a redirect to a private address", async () => {
		const seen = network(redirect("http://169.254.169.254/latest/"), ok);
		const res = await send(path, { url });
		expect(res.status).toBe(403);
		expect(seen).toHaveLength(1);
	});

	it("follows an allowed redirect", async () => {
		const seen = network(redirect("/moved"), ok);
		const res = await send(path, { url });
		expect(res.status).toBe(200);
		expect(seen[1]?.url).toBe(new URL("/moved", url).href);
	});

	it("stops a redirect loop", async () => {
		const seen = network(redirect(url));
		const res = await send(path, { url });
		expect(res.status).toBe(403);
		expect(seen).toHaveLength(6);
	});
});

describe("redirect handling", () => {
	it.each([
		["single", { url: "https://api.nasdaq.com/api/x" }],
		["bulk", { endPoints: [{ url: "https://api.nasdaq.com/api/x" }] }],
		["GET ?url=", undefined],
	])("keeps %s Nasdaq redirects on nasdaq.com", async (_name, body) => {
		const seen = network(redirect("https://example.com/"), ok);
		const res = await send(
			body === undefined
				? "/api/v1/markets/nasdaq?url=https://api.nasdaq.com/api/x"
				: "/api/v1/markets/nasdaq",
			body,
		);
		// A bulk reply is 200 and carries the refusal per item.
		if (body && "endPoints" in body) {
			expect(await res.json()).toMatchObject([{ status: "error" }]);
		} else {
			expect(res.status).toBe(403);
		}
		expect(seen).toHaveLength(1);
	});

	it("blocks a redirect off the Nasdaq allow-list", async () => {
		const seen = network(redirect("https://example.com/"), ok);
		const res = await send("/api/v1/markets/nasdaq", {
			url: "https://api.nasdaq.com/api/x",
		});
		expect(res.status).toBe(403);
		expect(seen).toHaveLength(1);
	});

	it("guards GET ?url= too", async () => {
		const seen = network(redirect("http://10.0.0.1/"), ok);
		const res = await send("/api/v1/ky?url=https://example.com/");
		expect(res.status).toBe(403);
		expect(seen).toHaveLength(1);
	});

	it("drops credentials across origins and turns a 302 POST into a GET", async () => {
		const seen = network(redirect("https://other.example/"), ok);
		await send("/api/v1/ky", {
			url: "https://example.com/",
			options: {
				method: "post",
				headers: { authorization: "Bearer secret" },
				json: { a: 1 },
			},
		});
		expect(seen[1]?.method).toBe("GET");
		expect(seen[1]?.headers.get("authorization")).toBeNull();
		expect(seen[1]?.headers.get("content-type")).toBeNull();
	});

	it("replays the body on a 307", async () => {
		const seen = network(redirect("/again", 307), ok);
		await send("/api/v1/ky", {
			url: "https://example.com/",
			options: { method: "post", json: { a: 1 } },
		});
		expect(seen[1]?.method).toBe("POST");
		expect(await seen[1]?.json()).toEqual({ a: 1 });
	});

	it("sends only harmless headers to another origin", async () => {
		const seen = network(redirect("https://other.example/"), ok);
		await send("/api/v1/ky", {
			url: "https://example.com/",
			options: {
				headers: {
					"x-api-key": "secret",
					referer: "https://a.example/?t=1",
					"accept-language": "el",
				},
			},
		});
		expect(seen[1]?.headers.get("x-api-key")).toBeNull();
		expect(seen[1]?.headers.get("referer")).toBeNull();
		expect(seen[1]?.headers.get("accept-language")).toBe("el");
	});

	it("refuses a redirect carrying credentials without retrying", async () => {
		const seen = network(redirect("https://u:p@example.com/"), ok);
		const res = await send("/api/v1/ky", { url: "https://example.com/" });
		expect(res.status).toBe(403);
		expect(seen).toHaveLength(1);
	});

	it("keeps a bodyless DELETE bodyless on a 307", async () => {
		const seen = network(redirect("/again", 307), ok);
		await send("/api/v1/ky", {
			url: "https://example.com/",
			options: { method: "delete" },
		});
		expect(seen[1]?.method).toBe("DELETE");
		expect(seen[1]?.body).toBeNull();
	});

	it("drops every body header when a POST becomes a GET", async () => {
		const seen = network(redirect("/again"), ok);
		await send("/api/v1/ky", {
			url: "https://example.com/",
			options: {
				method: "post",
				body: "x",
				headers: { "content-encoding": "gzip", "content-language": "el" },
			},
		});
		expect(seen[1]?.headers.get("content-encoding")).toBeNull();
		expect(seen[1]?.headers.get("content-language")).toBeNull();
	});
});

describe("GET ?url= and response headers", () => {
	const reply =
		(status: number, headers: Record<string, string> = {}): Reply =>
		() =>
			new Response(status === 204 ? null : '{"ok":true}', {
				status,
				headers: { "content-type": "application/json", ...headers },
			});

	it.each(["/api/v1/ky", "/api/v1/markets/nasdaq"])(
		"%s answers 400 without a url",
		async (path) => {
			const seen = network(ok);
			expect((await send(path)).status).toBe(400);
			expect(seen).toHaveLength(0);
		},
	);

	it.each(routes)("%s maps 204 to 200 and keeps a 404", async (path, url) => {
		network(reply(204), reply(404));
		const target = `${path}?url=${encodeURIComponent(url)}`;
		expect((await send(target)).status).toBe(200);
		expect((await send(target)).status).toBe(404);
	});

	it.each(routes)(
		"%s forwards cache headers but never set-cookie",
		async (path, url) => {
			network(
				reply(200, {
					etag: '"1"',
					"cache-control": "max-age=1",
					"last-modified": "Thu, 01 Jan 2026 00:00:00 GMT",
					"set-cookie": "a=1",
				}),
			);
			const res = await send(path, { url });
			expect(res.headers.get("etag")).toBe('"1"');
			expect(res.headers.get("cache-control")).toBe("max-age=1");
			expect(res.headers.get("last-modified")).toContain("2026");
			expect(res.headers.get("set-cookie")).toBeNull();
		},
	);

	it("serves the Nasdaq 100 list", async () => {
		// ts-markets fetches this itself, outside the guard, so the shared stub does not apply.
		const rows = [{ symbol: "AAPL", companyName: "Apple" }];
		const seen: string[] = [];
		vi.stubGlobal("fetch", async (input: Request) => {
			seen.push(input.url);
			return Response.json({
				data: { data: { rows } },
				status: { rCode: 200 },
			});
		});
		const res = await send("/api/v1/markets/nasdaq/groups/top100");
		expect(res.status).toBe(200);
		expect(JSON.stringify(await res.json())).toContain("AAPL");
		expect(seen[0]).toContain("nasdaq100");
	});
});

describe("malformed JSON bodies", () => {
	it.each([
		"/api/v1/ky",
		"/api/v1/markets/nasdaq",
		"/api/v1/markets/nasdaq/historical",
		"/api/v1/sql",
	])("%s answers 400", async (path) => {
		const seen = network(ok);
		for (const raw of ["{bad", "null", "[]", "123", '"str"']) {
			const app = createRouter(
				createEdgeLogger({ platform: "aws-lambda", section: "test" }),
			);
			const res = await app.request(
				path,
				{
					method: "POST",
					headers: {
						authorization: `Bearer ${TOKEN}`,
						"content-type": "application/json",
					},
					body: raw,
				},
				{ CORELIB_API_TOKEN: TOKEN },
			);
			expect([raw, res.status]).toEqual([raw, 400]);
		}
		expect(seen).toHaveLength(0);
	});
});
