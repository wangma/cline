import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GatewayTicket, RiskLevel } from "./types";

export interface CreateTicketInput {
	sessionId: string;
	pattern: string;
	normalizedCommand: string;
	level: RiskLevel;
	reason: string;
	ttlMs?: number;
	maxUses?: number;
}

export interface ConsumeTicketInput {
	sessionId: string;
	normalizedCommand: string;
}

export function resolveTicketStorePath(
	env: NodeJS.ProcessEnv = process.env,
): string {
	const override = env.CLINE_HUB_GATEWAY_TICKETS?.trim();
	if (override) return override;
	const hubHome =
		env.CLINE_HUB_HOME?.trim() || path.join(os.homedir(), ".cline-hub");
	return path.join(hubHome, "gateway-tickets.json");
}

function patternMatches(pattern: string, command: string): boolean {
	try {
		return new RegExp(pattern, "i").test(command);
	} catch {
		return pattern.toLowerCase() === command.toLowerCase();
	}
}

/**
 * Session-scoped approval tickets: after a human approves one command they can
 * grant a bounded reuse ticket for the same command/pattern. Tickets expire by
 * TTL and by use count, and never cover L3/L4 or `requiresHuman` commands.
 */
export class GatewayTicketStore {
	private tickets: GatewayTicket[] = [];
	private readonly now: () => number;
	private readonly storePath: string | null;

	constructor(
		options: {
			path?: string | null;
			now?: () => number;
			env?: NodeJS.ProcessEnv;
		} = {},
	) {
		this.now = options.now ?? (() => Date.now());
		this.storePath =
			options.path === null
				? null
				: (options.path ?? resolveTicketStorePath(options.env));
		this.load();
	}

	private load(): void {
		if (!this.storePath) return;
		let text: string;
		try {
			text = fs.readFileSync(this.storePath, "utf8");
		} catch {
			return;
		}
		try {
			const parsed = JSON.parse(text) as unknown;
			if (!Array.isArray(parsed)) return;
			this.tickets = parsed.filter(
				(entry): entry is GatewayTicket =>
					Boolean(entry) &&
					typeof entry === "object" &&
					typeof (entry as GatewayTicket).id === "string" &&
					typeof (entry as GatewayTicket).sessionId === "string",
			);
		} catch {
			// Ignore corrupted ticket stores; tickets are advisory shortcuts.
		}
		this.prune();
	}

	private save(): void {
		if (!this.storePath) return;
		try {
			fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
			fs.writeFileSync(
				this.storePath,
				JSON.stringify(this.tickets, null, 2),
				"utf8",
			);
		} catch {
			// Persistence is best-effort; in-memory tickets remain valid.
		}
	}

	prune(): GatewayTicket[] {
		const now = this.now();
		const before = this.tickets.length;
		this.tickets = this.tickets.filter((ticket) => ticket.expiresAt > now);
		if (this.tickets.length !== before) this.save();
		return this.tickets;
	}

	create(input: CreateTicketInput): GatewayTicket {
		this.prune();
		const now = this.now();
		const ttlMs = Math.max(1_000, input.ttlMs ?? 30 * 60_000);
		const ticket: GatewayTicket = {
			id: `ticket-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
			sessionId: input.sessionId,
			pattern: input.pattern,
			normalizedCommand: input.normalizedCommand,
			level: input.level,
			reason: input.reason,
			createdAt: now,
			expiresAt: now + ttlMs,
			uses: 0,
			maxUses: Math.max(1, input.maxUses ?? 3),
		};
		this.tickets.push(ticket);
		this.save();
		return ticket;
	}

	private findUsable(input: ConsumeTicketInput): GatewayTicket | undefined {
		return this.tickets.find(
			(entry) =>
				entry.sessionId === input.sessionId &&
				(entry.normalizedCommand.toLowerCase() ===
					input.normalizedCommand.toLowerCase() ||
					patternMatches(entry.pattern, input.normalizedCommand)),
		);
	}

	/** Non-consuming lookup used by shadow-mode counterfactual evaluation. */
	peek(input: ConsumeTicketInput): GatewayTicket | undefined {
		this.prune();
		return this.findUsable(input);
	}

	consume(input: ConsumeTicketInput): GatewayTicket | undefined {
		this.prune();
		const ticket = this.findUsable(input);
		if (!ticket) return undefined;
		ticket.uses += 1;
		if (ticket.uses >= ticket.maxUses) {
			this.tickets = this.tickets.filter((entry) => entry.id !== ticket.id);
		}
		this.save();
		return ticket;
	}

	revoke(id: string): boolean {
		const before = this.tickets.length;
		this.tickets = this.tickets.filter((ticket) => ticket.id !== id);
		if (this.tickets.length === before) return false;
		this.save();
		return true;
	}

	clear(sessionId?: string): number {
		const before = this.tickets.length;
		this.tickets = sessionId
			? this.tickets.filter((ticket) => ticket.sessionId !== sessionId)
			: [];
		this.save();
		return before - this.tickets.length;
	}

	list(sessionId?: string): GatewayTicket[] {
		this.prune();
		return sessionId
			? this.tickets.filter((ticket) => ticket.sessionId === sessionId)
			: [...this.tickets];
	}

	counts(): { active: number; total: number } {
		this.prune();
		return { active: this.tickets.length, total: this.tickets.length };
	}
}
