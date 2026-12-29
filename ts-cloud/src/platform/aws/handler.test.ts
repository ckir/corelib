import type { Context } from "aws-lambda";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { handler } from "./handler";

// The real Lambda entry, fed API Gateway HTTP API (payload 2.0) events.

const TOKEN = "lambda-t0ken-t0ken";

function invoke(
	method: string,
	path: string,
	options: { token?: string; body?: unknown; query?: string } = {},
) {
	const event = {
		version: "2.0",
		routeKey: "$default",
		rawPath: path,
		rawQueryString: options.query ?? "",
		headers: {
			"content-type": "application/json",
			...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
		},
		requestContext: {
			domainName: "x.execute-api.eu-west-1.amazonaws.com",
			http: { method, path, sourceIp: "203.0.113.1" },
		},
		body:
			options.body === undefined
				? undefined
				: Buffer.from(JSON.stringify(options.body)).toString("base64"),
		isBase64Encoded: options.body !== undefined,
	};
	return handler(
		event as unknown as Parameters<typeof handler>[0],
		{} as Context,
	) as Promise<{
		statusCode: number;
		body: string;
	}>;
}

beforeAll(() => {
	vi.stubEnv("CORELIB_API_TOKEN", TOKEN);
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => vi.unstubAllEnvs());

describe("Lambda handler", () => {
	it("answers /health", async () => {
		expect((await invoke("GET", "/health")).statusCode).toBe(200);
	});

	it("rejects a protected route without the token", async () => {
		const res = await invoke("GET", "/api/v1/ky", {
			query: "url=https://example.com/",
		});
		expect(res.statusCode).toBe(401);
	});

	it("proxies a base64 POST body", async () => {
		const seen: string[] = [];
		vi.stubGlobal("fetch", async (input: Request) => {
			seen.push(input.url);
			return Response.json({ ok: true });
		});
		const res = await invoke("POST", "/api/v1/ky", {
			token: TOKEN,
			body: { url: "https://example.com/x" },
		});
		expect(res.statusCode).toBe(200);
		expect(JSON.parse(res.body)).toEqual({ ok: true });
		expect(seen).toEqual(["https://example.com/x"]);
	});
});
