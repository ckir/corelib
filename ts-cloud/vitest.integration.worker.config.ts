import { createRequire } from "node:module";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const require = createRequire(import.meta.url);

export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			// A throwaway token so the protected routes can be exercised.
			miniflare: { bindings: { CORELIB_API_TOKEN: "worker-t0ken-t0ken" } },
		}),
	],
	// tough-cookie (via @ckirg/corelib-markets → yahoo-finance2) uses tldts, whose
	// ES6 bundle has a relative import `./src/suffix-trie` that miniflare's CJS-shim
	// cannot resolve (extensionless, not in workerd module registry). Alias tldts to
	// its self-contained CJS bundle to bypass the problematic ESM relative import.
	resolve: {
		alias: {
			tldts: require.resolve("tldts/dist/cjs/index.js"),
			// Vite would pick corelib's `browser` export, which has no endPoint. Wrangler bundles the
			// default entry, so the test must resolve the same one.
			"@ckirg/corelib": require.resolve("@ckirg/corelib"),
		},
	},
	test: {
		include: ["tests/integration/**/*.worker.integration.test.ts"],
	},
});
