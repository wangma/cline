import { listActiveConnectors } from "@cline/core";
import type { WebviewHubState } from "../webview-protocol";
import {
	clientSummariesPayload,
	toActionSessionSummary,
	webviewSessionsPayload,
} from "./session-mapping";
import type { HubContext } from "./state";
import { formatUptime, isActiveSession } from "./utils";

function activeSessionSummaries(ctx: HubContext) {
	return [...ctx.sessions.values()]
		.filter((session) =>
			isActiveSession(session.title, session.status, session.participantCount),
		)
		.sort((a, b) => b.updatedAt - a.updatedAt)
		.map(toActionSessionSummary);
}

export type HubHostInfo = { platform: string; arch: string; hostname: string };
export type HubServiceInfo = { autostart: boolean | null; manager: string };
export type HubVersionsInfo = { hub: string; bridge: string; core: string };

function envValue(name: string): string {
	return process.env[name]?.trim() || "unknown";
}

function envBoolean(name: string): boolean | null {
	const raw = process.env[name]?.trim().toLowerCase();
	if (raw === "true" || raw === "1" || raw === "yes") return true;
	if (raw === "false" || raw === "0" || raw === "no") return false;
	return null;
}

/**
 * Host identity + autostart info reported to the phone (MVD G4). Values come
 * from env vars set by the PC-side install/start script; when unset they stay
 * "unknown" so the Hub never guesses about its host.
 */
export function hostIdentityPayload(): {
	host: HubHostInfo;
	service: HubServiceInfo;
} {
	return {
		host: {
			platform: envValue("CLINE_HUB_HOST_PLATFORM"),
			arch: envValue("CLINE_HUB_HOST_ARCH"),
			hostname: envValue("CLINE_HUB_HOSTNAME"),
		},
		service: {
			autostart: envBoolean("CLINE_HUB_AUTOSTART"),
			manager: envValue("CLINE_HUB_SERVICE_MANAGER"),
		},
	};
}

export function versionsPayload(coreVersion?: string): HubVersionsInfo {
	return {
		hub: envValue("CLINE_HUB_VERSION"),
		bridge: envValue("CLINE_HUB_BRIDGE_VERSION"),
		core: coreVersion?.trim() || envValue("CLINE_HUB_CORE_VERSION"),
	};
}

export function hubStatePayload(ctx: HubContext): WebviewHubState {
	const sessionSummaries = activeSessionSummaries(ctx);
	const clientList = [...ctx.clients.values()].sort(
		(a, b) => a.connectedAt - b.connectedAt,
	);
	return {
		type: "hub_state",
		connected: Boolean(ctx.cline && ctx.uiClient),
		hubUrl: ctx.hubUrl,
		hubStartedAt: ctx.hubStartedAt,
		coreVersion: ctx.coreVersion,
		hubUptime: ctx.hubStartedAt
			? formatUptime(Date.now() - Date.parse(ctx.hubStartedAt))
			: undefined,
		clients: clientList,
		connectors: listActiveConnectors(),
		sessions: sessionSummaries,
		clientSummaries: clientSummariesPayload(ctx),
		sessionSummaries,
		events: ctx.events,
		lastWorkspaceRoot: ctx.lastSessionContext?.workspaceRoot,
		...hostIdentityPayload(),
		versions: versionsPayload(ctx.coreVersion),
	};
}

export function hubStatusPayload(ctx: HubContext) {
	const clientList = [...ctx.clients.values()].sort(
		(a, b) => a.connectedAt - b.connectedAt,
	);
	const sessionSummaries = activeSessionSummaries(ctx);
	return {
		address: ctx.hubUrl,
		status: ctx.hubHealthy ? "healthy" : "unhealthy",
		healthy: ctx.hubHealthy,
		connected: Boolean(ctx.cline && ctx.uiClient),
		startedAt: ctx.hubStartedAt,
		uptime: ctx.hubStartedAt
			? formatUptime(Date.now() - Date.parse(ctx.hubStartedAt))
			: undefined,
		coreVersion: ctx.coreVersion,
		clients: clientList.map((client) => ({
			clientId: client.clientId,
			displayName: client.displayName,
			clientType: client.clientType,
			version: client.version,
			pid: client.pid,
			connectedAt: new Date(client.connectedAt).toISOString(),
		})),
		activeSessions: sessionSummaries.length,
		...hostIdentityPayload(),
		versions: versionsPayload(ctx.coreVersion),
	};
}

export function broadcastHubState(ctx: HubContext): void {
	ctx.broadcast(hubStatePayload(ctx));
	ctx.broadcast(webviewSessionsPayload(ctx));
}
