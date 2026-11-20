import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { logger } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";
import {
	applyPreset,
	deletePreset,
	getPresetsDir,
	listPresets,
	loadPreset,
	savePreset,
	type SamplingPreset,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-presets";
import { lookupBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { cfgDefaultThinkingLevel, cfgPersonality, cfgTemperature } from "@oh-my-pi/pi-coding-agent/session/settings";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { YAML } from "bun";

// ─── Temp-dir fixture (all tests run against an isolated agent dir) ───────────

let state: SettingsTestState;
let tempDir: TempDir;

beforeEach(() => {
	state = beginSettingsTest();
	tempDir = TempDir.createSync("omp-preset-test-");
	setAgentDir(tempDir.path());
	__resetDirsFromEnvForTests();
});

afterEach(async () => {
	restoreSettingsTestState(state);
	__resetDirsFromEnvForTests();
	await tempDir.remove();
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function writePreset(name: string, p: SamplingPreset): Promise<void> {
	const dir = path.join(tempDir.path(), "presets");
	await fs.mkdir(dir, { recursive: true });
	await Bun.write(path.join(dir, `${name}.yml`), YAML.stringify(p));
}

function preset(overrides: Partial<SamplingPreset> = {}): SamplingPreset {
	return {
		name: overrides.name ?? "test",
		description: overrides.description ?? "Test preset",
		settings: overrides.settings ?? {},
	};
}

function output(): { calls: string[]; fn: (text: string) => void } {
	const calls: string[] = [];
	return { calls, fn: (text: string) => void calls.push(text) };
}

/** Invoke /preset <args> via the registered handle with a minimal runtime. */
async function runPreset(args: string, settings: Settings, outputFn: (text: string) => void): Promise<void> {
	const spec = lookupBuiltinSlashCommand("preset");
	if (!spec?.handle) throw new Error("preset command not found");
	await spec.handle({ name: "preset", args, text: `/preset ${args}` }, {
		settings,
		output: outputFn,
		refreshCommands: () => {},
		reloadPlugins: () => {},
		notifySessionPinChanged: () => {},
	} as unknown as SlashCommandRuntime);
}

// ─── Contract 1 — apply writes exact setting values ──────────────────────────

describe("applyPreset — exact values written", () => {
	it("writes numeric and enum setting values and returns applied keys", () => {
		const settings = Settings.isolated({});
		const p = preset({
			settings: { temperature: 0.4, defaultThinkingLevel: "high", personality: "pragmatic" },
		});

		const applied = applyPreset(p, settings);

		expect(cfgTemperature.get(settings)).toBe(0.4);
		expect(cfgDefaultThinkingLevel.get(settings)).toBe(Effort.High);
		expect(cfgPersonality.get(settings)).toBe("pragmatic");
		expect(applied).toContain("temperature: 0.4");
		expect(applied).toContain("defaultThinkingLevel: high");
		expect(applied).toContain("personality: pragmatic");
	});

	it("writes -1 sentinel values to reset a setting to provider default", () => {
		// Seed 0.9 in the global layer (same layer applyPreset writes to)
		const settings = Settings.isolated({});
		cfgTemperature.set(settings, 0.9);
		expect(cfgTemperature.get(settings)).toBe(0.9);

		applyPreset(preset({ settings: { temperature: -1 } }), settings);

		expect(cfgTemperature.get(settings)).toBe(-1);
	});
});

// ─── Contract 2 — apply skips invalid keys silently ──────────────────────────

describe("applyPreset — invalid data skipped", () => {
	it("skips type-mismatch and unknown keys; warns once per skip; makes no writes", () => {
		const settings = Settings.isolated({});
		const warnSpy = spyOn(logger, "warn");
		const p = preset({ settings: { temperature: "not-a-number", unknownKey: 1 } });

		const applied = applyPreset(p, settings);

		expect(applied).toHaveLength(0);
		expect(warnSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
		expect(cfgTemperature.get(settings)).toBe(-1); // default unchanged
	});

	it("skips invalid enum values such as 'off' for defaultThinkingLevel", () => {
		const settings = Settings.isolated({});
		const p = preset({ settings: { defaultThinkingLevel: "off" } });

		const applied = applyPreset(p, settings);

		expect(applied).toHaveLength(0);
	});
});

// ─── Contract 3 — list output includes all preset names ──────────────────────

describe("/preset list — human-readable output", () => {
	it("output contains each preset name and description", async () => {
		await writePreset("alpha", preset({ name: "alpha", description: "Alpha desc" }));
		await writePreset("beta", preset({ name: "beta", description: "Beta desc" }));

		const { calls, fn } = output();
		await runPreset("list", Settings.isolated({}), fn);

		expect(calls.join("\n")).toInclude("alpha");
		expect(calls.join("\n")).toInclude("beta");
	});

	it("reports missing presets dir with helpful hint", async () => {
		const { calls, fn } = output();
		await runPreset("list", Settings.isolated({}), fn);

		expect(calls.join("\n")).toInclude("/preset save");
	});
});

// ─── Contract 4 — unknown preset error names available options ────────────────

describe("/preset <name> — unknown preset error", () => {
	it("output names the bad input and the available presets", async () => {
		await writePreset("coding", preset({ name: "coding", description: "Coding" }));

		const { calls, fn } = output();
		await runPreset("unknown", Settings.isolated({}), fn);

		const text = calls.join("\n");
		expect(text).toInclude("unknown");
		expect(text).toInclude("coding");
	});
});

// ─── Contract 5 — save writes valid YAML with current settings ────────────────

describe("/preset save — YAML file written", () => {
	it("saves a valid YAML file containing current settings values", async () => {
		const settings = Settings.isolated({ temperature: 0.7, topP: 0.95 });

		await savePreset("mypreset", settings);

		const filePath = path.join(getPresetsDir(), "mypreset.yml");
		const parsed = YAML.parse(await Bun.file(filePath).text()) as SamplingPreset;

		expect(parsed.name).toBe("mypreset");
		expect(parsed.settings.temperature).toBe(0.7);
		expect(parsed.settings.topP).toBe(0.95);
		// -1 sentinels are written, not omitted
		expect("topK" in parsed.settings).toBe(true);
		expect(parsed.settings.topK).toBe(-1);
	});

	it("round-trips: saved preset can be loaded and applied back", async () => {
		const source = Settings.isolated({ temperature: 0.3, personality: "friendly" });
		await savePreset("roundtrip", source);

		const loaded = await loadPreset("roundtrip");
		expect(loaded).not.toBeNull();

		const target = Settings.isolated({});
		applyPreset(loaded!, target);

		expect(cfgTemperature.get(target)).toBe(0.3);
		expect(cfgPersonality.get(target)).toBe("friendly");
	});
});

// ─── Contract 6 — delete removes the file ────────────────────────────────────

describe("deletePreset — file removal", () => {
	it("returns true and removes the file on success", async () => {
		await writePreset("todelete", preset({ name: "todelete" }));
		expect(await loadPreset("todelete")).not.toBeNull();

		const result = await deletePreset("todelete");

		expect(result).toBe(true);
		expect(await loadPreset("todelete")).toBeNull();
	});

	it("returns false for a preset that does not exist", async () => {
		expect(await deletePreset("nonexistent")).toBe(false);
	});

	it(".yaml files are ignored — only .yml is the supported extension", async () => {
		// listPresets, loadPreset, and deletePreset all use .yml exclusively.
		// A .yaml file on disk is never listed, loaded, or deleted.
		const dir = path.join(tempDir.path(), "presets");
		await fs.mkdir(dir, { recursive: true });
		await Bun.write(path.join(dir, "yamlonly.yaml"), YAML.stringify(preset({ name: "yamlonly" })));

		expect(await deletePreset("yamlonly")).toBe(false); // no .yml counterpart
		expect(await loadPreset("yamlonly")).toBeNull(); // .yaml not read
		expect((await listPresets()).map(p => p.name)).not.toContain("yamlonly"); // .yaml not listed
	});
});
