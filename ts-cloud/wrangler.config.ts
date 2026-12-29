import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
	alias: {
		pino: "./src/platform/cloudflare/server-dep-stub.mjs",
		"pino-pretty": "./src/platform/cloudflare/server-dep-stub.mjs",
		"pino-lambda": "./src/platform/cloudflare/server-dep-stub.mjs",
		"pino-socket": "./src/platform/cloudflare/server-dep-stub.mjs",
		"@google-cloud/pino-logging-gcp-config":
			"./src/platform/cloudflare/server-dep-stub.mjs",
		postgres: "./src/platform/cloudflare/server-dep-stub.mjs",
		"@libsql/client": "./src/platform/cloudflare/server-dep-stub.mjs",
		"basic-ftp": "./src/platform/cloudflare/server-dep-stub.mjs",
		mongodb: "./src/platform/cloudflare/server-dep-stub.mjs",
	},
	dev: {
		port: 3000,
	},
});
