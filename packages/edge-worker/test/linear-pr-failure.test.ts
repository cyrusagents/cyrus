import { createLogger, setGlobalErrorReporter } from "cyrus-core";
import { expect, it, vi } from "vitest";
import {
	CheckoutFailure,
	checkoutAdvice,
	lookupAdvice,
	reportPRFailure,
} from "../src/linear-pr-failure.js";

it("forwards bounded diagnostics to the configured reporter without raw command data", () => {
	const reporter = {
		isEnabled: true,
		captureException: vi.fn(),
		captureMessage: vi.fn(),
		log: vi.fn(),
		flush: async () => true,
	};
	const previous = setGlobalErrorReporter(reporter);
	const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		const error = Object.assign(new Error("secret-fixture"), {
			stderr: "HTTP 403 secret-fixture",
			cmd: "secret-fixture",
			code: 1,
		});
		reportPRFailure(
			createLogger({ component: "EdgeWorker" }),
			"session-1",
			"origin",
			"lookup",
			error,
		);
		expect(reporter.captureMessage).toHaveBeenCalledTimes(1);
		const sent = JSON.stringify([
			reporter.captureMessage.mock.calls,
			reporter.log.mock.calls,
			consoleError.mock.calls,
		]);
		for (const value of ["session-1", "origin", "lookup", "HTTP 403"])
			expect(sent).toContain(value);
		expect(sent).not.toContain("secret-fixture");
		expect(reporter.captureException).not.toHaveBeenCalled();
	} finally {
		setGlobalErrorReporter(previous);
		consoleError.mockRestore();
	}
});

it("distinguishes missing tools, malformed JSON, timeouts and HTTP errors", () => {
	expect(lookupAdvice("origin", { code: "ENOENT" })).toContain(
		"origin auth login",
	);
	expect(lookupAdvice("gitlab", { code: "ENOENT" })).toContain("glab");
	expect(lookupAdvice("origin", new SyntaxError("secret"))).toContain(
		"unreadable",
	);
	expect(lookupAdvice("github", { status: 404 })).toContain("HTTP 404");
	expect(lookupAdvice("gitlab", { killed: true })).toContain("timed out");
	expect(lookupAdvice("origin", { stderr: "HTTP 403 secret" })).toContain(
		"denied access",
	);
});
it("offers distinct checkout recovery without forwarding arbitrary exceptions", () => {
	expect(checkoutAdvice(new CheckoutFailure("Unexpected origin"))).toContain(
		"fetch and push",
	);
	expect(checkoutAdvice(new CheckoutFailure("Worktree changed"))).toContain(
		"Preserve",
	);
	expect(checkoutAdvice(new Error("secret"))).not.toContain("secret");
});
