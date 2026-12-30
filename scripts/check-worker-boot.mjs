// Fails if the Cloudflare Worker, bundled the way `cf deploy` bundles it, does not start in workerd.
// The Worker tests and `cf deploy --dry-run` cannot see this: both pass with `nodejs_compat` removed
// from ts-cloud/cloudflare.config.ts, while the real Worker dies with `No such module "node:stream"`.
// Everything runs locally; nothing is uploaded. Needs Linux or macOS (it stops a process group).
// Run after `pnpm build-all`: `pnpm check:worker-boot`.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const START_TIMEOUT_MS = 90_000;
const REQUEST_TIMEOUT_MS = 10_000;
const CLOUD = resolve("ts-cloud");

async function freePort() {
	const server = createServer().listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address();
	server.close();
	await once(server, "close");
	return port;
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const { CORELIB_API_TOKEN: _ignored, ...env } = process.env;

// Start cf directly, not through pnpm: pnpm puts its child in another process group, which would
// outlive the kill below and keep the port.
const child = spawn(
	process.execPath,
	["node_modules/cf/bin/cf", "dev", "--port", String(port)],
	{ cwd: CLOUD, env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
);
let log = "";
let exited = false;
child.stdout.on("data", (d) => {
	log += d;
});
child.stderr.on("data", (d) => {
	log += d;
});
child.on("error", (e) => {
	log += String(e);
	exited = true;
});
child.on("exit", () => {
	exited = true;
});

function killGroup(signal) {
	try {
		process.kill(-child.pid, signal);
	} catch {
		// The group is already gone.
	}
}
for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => {
		killGroup("SIGKILL");
		process.exit(1);
	});
}

const request = (path, init) =>
	fetch(base + path, {
		...init,
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});

async function waitForHealth() {
	const deadline = Date.now() + START_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (exited) throw new Error("the dev server exited before it answered");
		try {
			return await request("/health");
		} catch {
			await sleep(250);
		}
	}
	throw new Error(`no answer from /health within ${START_TIMEOUT_MS} ms`);
}

let failure;
try {
	const health = await waitForHealth();
	const text = await health.text();
	if (health.status !== 200 || !text.includes('"platform":"cloudflare"')) {
		throw new Error(`/health answered ${health.status}: ${text}`);
	}
	// No token is configured here, so the route must deny with 503. A local .dev.vars file can supply
	// one, and then the missing header gives 401.
	const denied = await request("/api/v1/ky", { method: "POST" });
	if (denied.status !== 503 && denied.status !== 401) {
		throw new Error(
			`/api/v1/ky without a token answered ${denied.status}, expected 503 or 401`,
		);
	}
	console.log(
		`worker boot OK: /health 200, /api/v1/ky without a token ${denied.status}`,
	);
} catch (e) {
	failure = e;
} finally {
	killGroup("SIGTERM");
	for (let i = 0; i < 20 && !exited; i++) await sleep(250);
	killGroup("SIGKILL");
}

if (failure) {
	console.error(`Worker boot check failed: ${failure.message}`);
	console.error(log);
	process.exit(1);
}
process.exit(0);
