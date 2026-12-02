import type { EdgeWorkerConfig } from "cyrus-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunnerSelectionService } from "../src/RunnerSelectionService.js";

const envKeys = [
	"CLAUDE_CODE_OAUTH_TOKEN",
	"ANTHROPIC_API_KEY",
	"GEMINI_API_KEY",
	"OPENAI_API_KEY",
	"CURSOR_API_KEY",
	"OPENCODE_API_KEY",
] as const;

describe("RunnerSelectionService", () => {
	const originalEnv: Record<string, string | undefined> = {};

	beforeEach(() => {
		for (const key of envKeys) {
			originalEnv[key] = process.env[key];
			delete process.env[key];
		}
	});

	afterEach(() => {
		for (const key of envKeys) {
			const value = originalEnv[key];
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	});

	it("does not auto-detect OpenCode from an API key because OpenCode auth is CLI-managed", () => {
		process.env.OPENCODE_API_KEY = "not-used-by-opencode";

		const service = new RunnerSelectionService({} as EdgeWorkerConfig);

		expect(service.getDefaultRunner()).toBe("claude");
	});

	it("supports explicit OpenCode default runner without requiring model config", () => {
		const service = new RunnerSelectionService({
			defaultRunner: "opencode",
		} as EdgeWorkerConfig);

		expect(service.getDefaultRunner()).toBe("opencode");
		expect(service.getDefaultModelForRunner("opencode")).toBeUndefined();
		expect(
			service.getDefaultFallbackModelForRunner("opencode"),
		).toBeUndefined();
	});

	it("does not infer OpenCode from provider/model syntax unless configured", () => {
		const service = new RunnerSelectionService({} as EdgeWorkerConfig);

		const selection = service.determineRunnerSelection(
			[],
			"[model=anthropic/claude-sonnet-4.5]",
		);

		expect(selection.runnerType).toBe("claude");
		expect(selection.modelOverride).toBe("anthropic/claude-sonnet-4.5");
	});

	it("infers OpenCode from provider/model syntax when configured", () => {
		const service = new RunnerSelectionService({
			inferOpenCodeRunnerFromProviderModel: true,
		} as EdgeWorkerConfig);

		const selection = service.determineRunnerSelection(
			[],
			"[model=anthropic/claude-sonnet-4.5]",
		);

		expect(selection.runnerType).toBe("opencode");
		expect(selection.modelOverride).toBe("anthropic/claude-sonnet-4.5");
	});

	it("keeps explicit OpenCode model selection independent of provider/model inference", () => {
		const service = new RunnerSelectionService({} as EdgeWorkerConfig);

		const selection = service.determineRunnerSelection(
			[],
			"[agent=opencode]\n[model=openai/gpt-5]",
		);

		expect(selection.runnerType).toBe("opencode");
		expect(selection.modelOverride).toBe("openai/gpt-5");
	});

	it("selects OpenCode runner and provider-qualified model from a three-part label", () => {
		const service = new RunnerSelectionService({} as EdgeWorkerConfig);

		const selection = service.determineRunnerSelection([
			"opencode/openai/gpt-5.5",
		]);

		expect(selection.runnerType).toBe("opencode");
		expect(selection.modelOverride).toBe("openai/gpt-5.5");
		expect(selection.fallbackModelOverride).toBeUndefined();
	});

	it("passes two-part OpenCode labels through for runner validation", () => {
		const service = new RunnerSelectionService({} as EdgeWorkerConfig);

		const selection = service.determineRunnerSelection([
			"opencode/kimi-k2.7-code",
		]);

		expect(selection.runnerType).toBe("opencode");
		expect(selection.modelOverride).toBe("opencode/kimi-k2.7-code");
	});

	it("maps openai provider labels to the Codex runner", () => {
		const service = new RunnerSelectionService({} as EdgeWorkerConfig);

		const selection = service.determineRunnerSelection(["openai/gpt-5.5"]);

		expect(selection.runnerType).toBe("codex");
		expect(selection.modelOverride).toBe("gpt-5.5");
	});

	it("maps GPT-6 Astra labels to the Codex runner", () => {
		const service = new RunnerSelectionService({} as EdgeWorkerConfig);

		const selection = service.determineRunnerSelection(["gpt-6-astra"]);

		expect(selection.runnerType).toBe("codex");
		expect(selection.modelOverride).toBe("gpt-6-astra");
		expect(selection.fallbackModelOverride).toBe("gpt-5.2-codex");
	});

	it("lets description selectors override provider/model labels", () => {
		const service = new RunnerSelectionService({} as EdgeWorkerConfig);

		const selection = service.determineRunnerSelection(
			["opencode/openai/gpt-5.5"],
			"[agent=claude]\n[model=sonnet]",
		);

		expect(selection.runnerType).toBe("claude");
		expect(selection.modelOverride).toBe("sonnet");
	});

	describe("antigravity runner", () => {
		it("is opt-in: a GEMINI_API_KEY alone still auto-selects the Gemini runner", () => {
			process.env.GEMINI_API_KEY = "test-key";
			const service = new RunnerSelectionService({} as EdgeWorkerConfig);
			expect(service.getDefaultRunner()).toBe("gemini");
		});

		it("selects Antigravity from a label with the configured default model", () => {
			const service = new RunnerSelectionService({
				antigravityDefaultModel: "qwen3:8b",
			} as EdgeWorkerConfig);
			expect(service.determineRunnerSelection(["Antigravity"])).toEqual({
				runnerType: "antigravity",
				modelOverride: "qwen3:8b",
				fallbackModelOverride: undefined,
			});
		});

		it("keeps Gemini models when the agent tag selects Antigravity", () => {
			const service = new RunnerSelectionService({} as EdgeWorkerConfig);
			const selection = service.determineRunnerSelection(
				[],
				"Do it [agent=antigravity] [model=gemini-3-flash]",
			);
			expect(selection).toEqual({
				runnerType: "antigravity",
				modelOverride: "gemini-3-flash",
				fallbackModelOverride: undefined,
			});
		});

		it("selects Antigravity and a local model from an antigravity/<model> label", () => {
			const service = new RunnerSelectionService({} as EdgeWorkerConfig);
			const selection = service.determineRunnerSelection([
				"antigravity/qwen3:8b",
			]);
			expect(selection.runnerType).toBe("antigravity");
			expect(selection.modelOverride).toBe("qwen3:8b");
		});

		it("still resets Claude models that conflict with an Antigravity agent tag", () => {
			const service = new RunnerSelectionService({} as EdgeWorkerConfig);
			const selection = service.determineRunnerSelection(
				["opus"],
				"[agent=antigravity]",
			);
			expect(selection.runnerType).toBe("antigravity");
			expect(selection.modelOverride).toBeUndefined();
		});
	});
});
