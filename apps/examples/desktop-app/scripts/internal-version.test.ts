import { describe, expect, it } from "bun:test";

import {
	INTERNAL_VERSION_ENV,
	internalDateStamp,
	internalVersion,
	internalVersionConfig,
	internalVersionDefineArgs,
} from "./internal-version";

describe("internal version", () => {
	it("formats the date stamp in UTC", () => {
		expect(internalDateStamp(new Date("2026-12-09T23:30:00Z"))).toBe(
			"20261209",
		);
		expect(internalDateStamp(new Date("2026-01-02T00:00:00Z"))).toBe(
			"20260102",
		);
	});

	it("tags the base version with the internal channel, date and commit", () => {
		expect(
			internalVersion({
				baseVersion: "0.0.51",
				commit: "1a2b3c4",
				date: "20261209",
			}),
		).toBe("0.0.51-internal.20261209.1a2b3c4");
	});

	it("keeps only X.Y.Z of the base version", () => {
		expect(
			internalVersion({
				baseVersion: "0.0.14-beta.1",
				commit: "1a2b3c4",
				date: "20261209",
			}),
		).toBe("0.0.14-internal.20261209.1a2b3c4");
	});

	it("marks uncommitted work and normalizes the commit sha", () => {
		expect(
			internalVersion({
				baseVersion: "0.0.51",
				commit: "1A2B3C4\n",
				dirty: true,
				date: "20261209",
			}),
		).toBe("0.0.51-internal.20261209.1a2b3c4.dirty");
	});

	it("rejects inputs that could not round-trip through semver", () => {
		expect(() =>
			internalVersion({
				baseVersion: "not-a-version",
				commit: "1a2b3c4",
				date: "20261209",
			}),
		).toThrow(/expected a semver version/);
		expect(() =>
			internalVersion({
				baseVersion: "0.0.51",
				commit: "1a2b3c4",
				date: "2026-12-09",
			}),
		).toThrow(/expected YYYYMMDD/);
		expect(() =>
			internalVersion({ baseVersion: "0.0.51", commit: "", date: "20261209" }),
		).toThrow(/without a commit sha/);
	});

	it("always inlines the version so bundles never read runtime env", () => {
		expect(
			internalVersionDefineArgs({
				[INTERNAL_VERSION_ENV]: "0.0.51-internal.20261209.1a2b3c4",
			}),
		).toEqual([
			"--define",
			'process.env.CLINE_DESKTOP_BUILD_VERSION="0.0.51-internal.20261209.1a2b3c4"',
		]);
		expect(internalVersionDefineArgs({})).toEqual([
			"--define",
			'process.env.CLINE_DESKTOP_BUILD_VERSION=""',
		]);
	});

	it("writes a tauri config layer carrying only the version", () => {
		const config = JSON.parse(
			internalVersionConfig("0.0.51-internal.20261209.1a2b3c4"),
		);
		expect(config).toEqual({
			$schema: "https://schema.tauri.app/config/2",
			version: "0.0.51-internal.20261209.1a2b3c4",
		});
	});
});
