import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "ts-cloud",
		compatibilityDate: "2025-02-04",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "src/platform/cloudflare/worker.ts",
		env: {
			PLATFORM: bindings.text("cloudflare"),
			// Required: a first deploy supplies it with --secrets-file; later deploys keep it.
			CORELIB_API_TOKEN: bindings.secret(),
			// Optional: CORELIB_TURSO_URL, CORELIB_TURSO_TOKEN. Set them as secrets; a deploy
			// removes plain-text variables added in the dashboard.
		},
	},
});
