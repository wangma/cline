import { afterEach, describe, expect, it } from "vitest";
import type { HubContext } from "./state";
import {
	hostIdentityPayload,
	hubStatePayload,
	hubStatusPayload,
	versionsPayload,
} from "./state-payloads";

const ENV_KEYS = [
	"CLINE_HUB_HOST_PLATFORM",
	"CLINE_HUB_HOST_ARCH",
	"CLINE_HUB_HOSTNAME",
	"CLINE_HUB_AUTOSTART",
	"CLINE_HUB_SERVICE_MANAGER",
	"CLINE_HUB_VERSION",
	"CLINE_HUB_BRIDGE_VERSION",
	"CLINE_HUB_CORE_VERSION",
];

describe("hub host identity payload", () => {
	const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

	afterEach(() => {
		for (const key of ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	});

	it("defaults to unknown when env vars are missing", () => {
		for (const key of ENV_KEYS) delete process.env[key];
		expect(hostIdentityPayload()).toEqual({
			host: { platform: "unknown", arch: "unknown", hostname: "unknown" },
			service: { autostart: null, manager: "unknown" },
		});
		expect(versionsPayload(undefined)).toEqual({
			hub: "unknown",
			bridge: "unknown",
			core: "unknown",
		});
	});

	it("reads host, autostart, and version env overrides", () => {
		process.env.CLINE_HUB_HOST_PLATFORM = "linux";
		process.env.CLINE_HUB_HOST_ARCH = "arm64";
		process.env.CLINE_HUB_HOSTNAME = "demo-host";
		process.env.CLINE_HUB_AUTOSTART = "true";
		process.env.CLINE_HUB_SERVICE_MANAGER = "systemd-user";
		process.env.CLINE_HUB_VERSION = "1.2.3";
		process.env.CLINE_HUB_BRIDGE_VERSION = "1.7.18";
		expect(hostIdentityPayload()).toEqual({
			host: { platform: "linux", arch: "arm64", hostname: "demo-host" },
			service: { autostart: true, manager: "systemd-user" },
		});
		expect(versionsPayload("0.5.0")).toEqual({
			hub: "1.2.3",
			bridge: "1.7.18",
			core: "0.5.0",
		});
		process.env.CLINE_HUB_AUTOSTART = "no";
		expect(hostIdentityPayload().service.autostart).toBe(false);
	});

	it("includes host/versions/service in hub state and status payloads", () => {
		process.env.CLINE_HUB_HOST_PLATFORM = "linux";
		process.env.CLINE_HUB_HOST_ARCH = "x64";
		process.env.CLINE_HUB_HOSTNAME = "demo-host";
		process.env.CLINE_HUB_AUTOSTART = "1";
		process.env.CLINE_HUB_SERVICE_MANAGER = "systemd-user";
		process.env.CLINE_HUB_VERSION = "1.2.3";
		const ctx = {
			hubUrl: "http://127.0.0.1:8787",
			hubStartedAt: undefined,
			hubHealthy: true,
			cline: {},
			uiClient: {},
			clients: new Map(),
			sessions: new Map(),
			events: [],
			coreVersion: "0.5.0",
		} as unknown as HubContext;

		const status = hubStatusPayload(ctx);
		expect(status.host).toEqual({
			platform: "linux",
			arch: "x64",
			hostname: "demo-host",
		});
		expect(status.service).toEqual({
			autostart: true,
			manager: "systemd-user",
		});
		expect(status.versions).toEqual({
			hub: "1.2.3",
			bridge: "unknown",
			core: "0.5.0",
		});

		const state = hubStatePayload(ctx);
		expect(state.host?.hostname).toBe("demo-host");
		expect(state.service?.autostart).toBe(true);
		expect(state.versions?.core).toBe("0.5.0");
	});
});
