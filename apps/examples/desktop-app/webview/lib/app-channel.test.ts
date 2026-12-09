import { describe, expect, it } from "vitest";

import {
	BETA_PRODUCT_NAME,
	INTERNAL_PRODUCT_NAME,
	isBetaVersion,
	isInternalVersion,
	productNameForVersion,
	STABLE_PRODUCT_NAME,
} from "./app-channel";

describe("app channel", () => {
	it("detects beta builds from the prerelease version suffix", () => {
		expect(isBetaVersion("0.0.14-beta.1")).toBe(true);
		expect(isBetaVersion("1.2.3-beta.12")).toBe(true);
		expect(isBetaVersion("0.0.13")).toBe(false);
		expect(isBetaVersion("")).toBe(false);
		expect(isBetaVersion(null)).toBe(false);
		expect(isBetaVersion(undefined)).toBe(false);
	});

	it("detects internal builds from the prerelease version suffix", () => {
		expect(isInternalVersion("0.0.51-internal.20261209.1a2b3c4")).toBe(true);
		expect(isInternalVersion("0.0.51-internal.20261209.1a2b3c4.dirty")).toBe(
			true,
		);
		expect(isInternalVersion("0.0.51")).toBe(false);
		expect(isInternalVersion("0.0.14-beta.1")).toBe(false);
		expect(isInternalVersion("")).toBe(false);
		expect(isInternalVersion(null)).toBe(false);
		expect(isInternalVersion(undefined)).toBe(false);
	});

	it("maps the version to the shipped product name", () => {
		expect(productNameForVersion("0.0.14-beta.1")).toBe(BETA_PRODUCT_NAME);
		expect(productNameForVersion("0.0.13")).toBe(STABLE_PRODUCT_NAME);
		expect(productNameForVersion("0.0.51-internal.20261209.1a2b3c4")).toBe(
			INTERNAL_PRODUCT_NAME,
		);
		expect(productNameForVersion(null)).toBe(STABLE_PRODUCT_NAME);
	});
});
