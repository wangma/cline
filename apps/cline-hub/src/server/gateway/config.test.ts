import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	defaultGatewayConfig,
	loadGatewayConfig,
	parseGatewayConfig,
	resolveGatewayConfigPath,
} from "./config";

const tempDirs: string[] = [];

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-config-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("gateway config", () => {
	it("defaults to disabled when the config file is missing", () => {
		const configPath = path.join(tempDir(), "gateway.json");
		const config = loadGatewayConfig({ path: configPath, env: {} });
		expect(config.enabled).toBe(false);
		expect(config.source.loaded).toBe(false);
		expect(config.source.warnings).toEqual([]);
	});

	it("resolves config path from env overrides", () => {
		expect(
			resolveGatewayConfigPath({
				env: { CLINE_HUB_GATEWAY_CONFIG: "/custom/gateway.json" },
			}),
		).toBe("/custom/gateway.json");
		expect(
			resolveGatewayConfigPath({ env: { CLINE_HUB_HOME: "/hub" } }),
		).toBe(path.join("/hub", "gateway.json"));
	});

	it("parses enabled flag, allow rules, patterns and judge config", () => {
		const config = parseGatewayConfig(
			{
				enabled: true,
				allowRules: [{ pattern: "^npm test$", reason: "tests" }],
				denyPatterns: ["rm\\s+-rf\\s+/"],
				askHumanPatterns: ["\\bsudo\\b"],
				allowedHosts: ["api.github.com"],
				limits: { maxCommandsPerSession: 30, ticketMaxUses: 4 },
				judge: {
					stage: "shadow",
					baseUrl: "http://127.0.0.1:11434/v1",
					model: "llama3",
					timeoutMs: 1500,
				},
			},
			{ path: "/tmp/gateway.json" },
		);
		expect(config.enabled).toBe(true);
		expect(config.allowRules).toHaveLength(1);
		expect(config.allowRules[0]?.pattern.test("npm test")).toBe(true);
		expect(config.denyPatterns.some((pattern) => pattern.test("rm -rf /"))).toBe(
			true,
		);
		expect(config.limits.maxCommandsPerSession).toBe(30);
		expect(config.limits.ticketMaxUses).toBe(4);
		expect(config.judge.stage).toBe("shadow");
		expect(config.judge.timeoutMs).toBe(1500);
		expect(config.source).toMatchObject({ path: "/tmp/gateway.json", loaded: true });
	});

	it("warns on invalid regex patterns without throwing", () => {
		const config = parseGatewayConfig({ enabled: true, denyPatterns: ["(["] });
		expect(config.source.warnings.some((warning) => warning.includes("deny"))).toBe(
			true,
		);
		expect(config.denyPatterns).toHaveLength(0);
	});

	it("reports invalid JSON as a source error", () => {
		const dir = tempDir();
		const configPath = path.join(dir, "gateway.json");
		fs.writeFileSync(configPath, "{not json", "utf8");
		const config = loadGatewayConfig({ path: configPath, env: {} });
		expect(config.enabled).toBe(false);
		expect(config.source.error).toContain("invalid JSON");
	});

	it("lets the env kill switch force enablement", () => {
		const dir = tempDir();
		const configPath = path.join(dir, "gateway.json");
		fs.writeFileSync(configPath, JSON.stringify({ enabled: false }), "utf8");
		const config = loadGatewayConfig({
			path: configPath,
			env: { CLINE_HUB_GATEWAY_ENABLED: "1" },
		});
		expect(config.enabled).toBe(true);
	});

	it("applies the env enable flag when the config file is missing", () => {
		const configPath = path.join(tempDir(), "gateway.json");
		for (const value of ["1", "true", " TRUE "]) {
			const config = loadGatewayConfig({
				path: configPath,
				env: { CLINE_HUB_GATEWAY_ENABLED: value },
			});
			expect(config.enabled).toBe(true);
			expect(config.source.loaded).toBe(false);
			expect(config.source.error).toBeUndefined();
		}
		const disabled = loadGatewayConfig({
			path: configPath,
			env: { CLINE_HUB_GATEWAY_ENABLED: "0" },
		});
		expect(disabled.enabled).toBe(false);
	});

	it("applies the env enable flag when the config file is invalid", () => {
		const dir = tempDir();
		const configPath = path.join(dir, "gateway.json");
		fs.writeFileSync(configPath, "{not json", "utf8");
		const config = loadGatewayConfig({
			path: configPath,
			env: { CLINE_HUB_GATEWAY_ENABLED: "1" },
		});
		expect(config.enabled).toBe(true);
		expect(config.source.error).toContain("invalid JSON");
	});

	it("lets the env disable an enabled config file", () => {
		const dir = tempDir();
		const configPath = path.join(dir, "gateway.json");
		fs.writeFileSync(configPath, JSON.stringify({ enabled: true }), "utf8");
		const config = loadGatewayConfig({
			path: configPath,
			env: { CLINE_HUB_GATEWAY_ENABLED: "false" },
		});
		expect(config.enabled).toBe(false);
	});

	it("uses a 3 second default judge timeout", () => {
		expect(defaultGatewayConfig().judge.timeoutMs).toBe(3_000);
	});
});
