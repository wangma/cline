import { describe, expect, it } from "vitest";
import { GatewayTicketStore } from "./tickets";

function createStore(now: { value: number }) {
	return new GatewayTicketStore({
		path: null,
		now: () => now.value,
	});
}

describe("GatewayTicketStore", () => {
	it("consumes a matching ticket up to maxUses then expires it", () => {
		const now = { value: 1_000 };
		const store = createStore(now);
		const ticket = store.create({
			sessionId: "s1",
			pattern: "^npm test$",
			normalizedCommand: "npm test",
			level: "L2",
			reason: "approved once",
			ttlMs: 60_000,
			maxUses: 2,
		});
		expect(store.counts()).toEqual({ active: 1, total: 1 });

		expect(
			store.consume({ sessionId: "s1", normalizedCommand: "npm test" })?.id,
		).toBe(ticket.id);
		expect(
			store.consume({ sessionId: "s1", normalizedCommand: "npm test" })?.id,
		).toBe(ticket.id);
		expect(
			store.consume({ sessionId: "s1", normalizedCommand: "npm test" }),
		).toBeUndefined();
	});

	it("is scoped to the session", () => {
		const now = { value: 1_000 };
		const store = createStore(now);
		store.create({
			sessionId: "s1",
			pattern: "^npm test$",
			normalizedCommand: "npm test",
			level: "L2",
			reason: "approved once",
		});
		expect(
			store.consume({ sessionId: "s2", normalizedCommand: "npm test" }),
		).toBeUndefined();
	});

	it("expires tickets after their ttl", () => {
		const now = { value: 1_000 };
		const store = createStore(now);
		store.create({
			sessionId: "s1",
			pattern: "^bun run build$",
			normalizedCommand: "bun run build",
			level: "L2",
			reason: "approved once",
			ttlMs: 5_000,
		});
		now.value += 5_001;
		expect(
			store.consume({ sessionId: "s1", normalizedCommand: "bun run build" }),
		).toBeUndefined();
		expect(store.counts()).toEqual({ active: 0, total: 0 });
	});

	it("does not match unrelated commands", () => {
		const now = { value: 1_000 };
		const store = createStore(now);
		store.create({
			sessionId: "s1",
			pattern: "^npm test$",
			normalizedCommand: "npm test",
			level: "L2",
			reason: "approved once",
		});
		expect(
			store.consume({ sessionId: "s1", normalizedCommand: "npm test --watch" }),
		).toBeUndefined();
	});
});
