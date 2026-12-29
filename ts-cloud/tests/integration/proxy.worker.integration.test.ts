import { SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

// The worker runs in this same isolate, so stubbing fetch replaces its outbound network only.
// The Request, Response and redirect handling under test are workerd's own.

const TOKEN = "worker-t0ken-t0ken";

function network(...replies: Response[]) {
	// workerd forbids reading a body outside its request, so record what is needed here.
	const seen: {
		url: string;
		method: string;
		redirect: string;
		body: string;
	}[] = [];
	vi.stubGlobal("fetch", async (input: Request, init?: RequestInit) => {
		const req = new Request(input, init);
		const reply = replies[seen.length] ?? Response.json({ ok: true });
		const { url, method, redirect } = req;
		seen.push({ url, method, redirect, body: await req.text() });
		return reply;
	});
	return seen;
}

function proxy(body: unknown, path = "/api/v1/ky", token = TOKEN) {
	return SELF.fetch(`http://itest.local${path}`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
		},
		body: JSON.stringify(body),
	});
}

const redirect = (location: string, status = 302) =>
	new Response(null, { status, headers: { location } });

afterEach(() => vi.unstubAllGlobals());

describe("ts-cloud worker (edge/proxy)", () => {
	it("[cloud.worker.health] responds to /health in the workerd sandbox", async () => {
		const res = await SELF.fetch("http://itest.local/health");
		expect(res.status).toBe(200);
	});

	it("[cloud.worker.auth] rejects a wrong token without fetching", async () => {
		const seen = network();
		const res = await proxy(
			{ url: "https://example.com/" },
			"/api/v1/ky",
			"wrong",
		);
		expect(res.status).toBe(401);
		expect(seen).toHaveLength(0);
	});

	it("[cloud.worker.ssrf] rejects a private target", async () => {
		const seen = network();
		expect((await proxy({ url: "http://127.0.0.1/" })).status).toBe(400);
		expect(seen).toHaveLength(0);
	});

	it("[cloud.worker.proxy] follows a 307 by hand and replays the body", async () => {
		const seen = network(redirect("/again", 307));
		const res = await proxy({
			url: "https://example.com/",
			options: { method: "post", json: { a: 1 } },
		});
		expect(res.status).toBe(200);
		expect(seen.map((r) => r.redirect)).toEqual(["manual", "manual"]);
		expect(seen.map((r) => [r.method, r.url])).toEqual([
			["POST", "https://example.com/"],
			["POST", "https://example.com/again"],
		]);
		expect(seen[1]?.body).toBe('{"a":1}');
	});

	it("[cloud.worker.redirect] refuses a redirect to a private address", async () => {
		const seen = network(redirect("http://169.254.169.254/"));
		const res = await proxy({ url: "https://example.com/" });
		expect(res.status).toBe(403);
		expect(seen).toHaveLength(1);
	});
});
