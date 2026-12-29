// =============================================
// FILE: ts-markets/src/nasdaq/mongoSymbolStore.errors.test.ts
// PURPOSE: Which driver errors become SymbolStoreUnavailableError (what trips the circuit breaker), and the
// client options under Lambda. The connect cases need no server; the mid-operation cases need a real one.
// =============================================

import {
	Collection,
	MongoClient,
	MongoNetworkError,
	MongoServerError,
} from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeMongo, uniqueDatabaseName } from "../test-utils/mongo";
import { __clientRegistrySize, MongoSymbolStore } from "./mongoSymbolStore";
import { SymbolStoreUnavailableError } from "./symbolStore";

const runtime = vi.hoisted(() => ({ name: "node" }));
vi.mock("@ckirg/corelib", async (importOriginal) => ({
	...(await importOriginal<typeof import("@ckirg/corelib")>()),
	detectRuntime: () => runtime.name,
}));

const authFailed = () =>
	new MongoServerError({
		message: "Authentication failed.",
		code: 18,
		codeName: "AuthenticationFailed",
	});

afterEach(() => {
	runtime.name = "node";
	vi.restoreAllMocks();
});

describe("MongoSymbolStore connect errors (no server)", () => {
	const store = () =>
		new MongoSymbolStore({ uri: "mongodb://127.0.0.1:1", database: "d" });

	it.each([
		["a network error", () => new MongoNetworkError("socket closed")],
		["an authentication failure", authFailed],
	])("reports %s as unavailable and keeps no client", async (_name, make) => {
		vi.spyOn(MongoClient.prototype, "connect").mockRejectedValue(make());
		await expect(store().init()).rejects.toBeInstanceOf(
			SymbolStoreUnavailableError,
		);
		expect(__clientRegistrySize()).toBe(0);
	});

	it("passes any other server error through", async () => {
		const other = new MongoServerError({ message: "nope", code: 13 });
		vi.spyOn(MongoClient.prototype, "connect").mockRejectedValue(other);
		await expect(store().init()).rejects.toBe(other);
	});

	it.each([
		["aws-lambda", { maxPoolSize: 2, serverSelectionTimeoutMS: 5000 }],
		["node", { maxPoolSize: 100, serverSelectionTimeoutMS: 30_000 }],
	])("sizes the client for %s", async (name, expected) => {
		runtime.name = name;
		let seen: unknown;
		vi.spyOn(MongoClient.prototype, "connect").mockImplementation(function (
			this: MongoClient,
		) {
			seen = this.options;
			return Promise.reject(new MongoNetworkError("stop here"));
		});
		await expect(store().init()).rejects.toThrow();
		expect(seen).toMatchObject(expected);
	});
});

describeMongo("MongoSymbolStore errors after connect (real MongoDB)", (uri) => {
	it("maps a network error to unavailable but not a late authentication error", async () => {
		const database = uniqueDatabaseName("mongoSymbolStore.errors.test.ts");
		const s = new MongoSymbolStore({ uri, database });
		await s.init();
		try {
			const find = vi.spyOn(Collection.prototype, "findOne");
			find.mockRejectedValueOnce(new MongoNetworkError("socket closed"));
			await expect(s.find("AAPL")).rejects.toBeInstanceOf(
				SymbolStoreUnavailableError,
			);
			const late = authFailed();
			find.mockRejectedValueOnce(late);
			await expect(s.find("AAPL")).rejects.toBe(late);
		} finally {
			await s.close();
			const admin = new MongoClient(uri);
			await admin.db(database).dropDatabase();
			await admin.close();
		}
	});
});
