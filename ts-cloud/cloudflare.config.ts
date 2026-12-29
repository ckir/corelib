import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "ts-cloud",
		compatibilityDate: "2025-02-04",
		compatibilityFlags: [
			"nodejs_compat",
		],
		entrypoint: "src/platform/cloudflare/worker.ts",
		env: {
			PLATFORM: bindings.text("cloudflare"),
			// Set once with `cf workers secrets`; the protected routes answer 503 without it.
			CORELIB_API_TOKEN: bindings.secret(),
			// Optional Turso settings: CORELIB_TURSO_URL, CORELIB_TURSO_TOKEN.
		},
	},
});
