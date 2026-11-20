import * as fs from "node:fs/promises";
import * as path from "node:path";
import { YAML } from "bun";
import { getAgentDir, isEnoent, logger } from "@oh-my-pi/pi-utils";
import { lookup as lookupSetting } from "../config/registry";
import type { Settings } from "../config/settings";
import { commandConsumed, errorMessage, parseSubcommand, usage } from "./helpers/parse";
import type { SlashCommandSpec } from "./types";

// ─── Schema ──────────────────────────────────────────────────────────────────

export interface SamplingPreset {
	name: string;
	description: string;
	settings: Record<string, unknown>;
}

// ─── Constants ───────────────────────────────────────────────────────────────

/**
 * Setting ids a preset file may configure.
 * Values outside this set are silently skipped so a preset can never
 * write arbitrary config keys.
 */
const ALLOWED_SETTING_IDS: Readonly<Record<string, true>> = {
	temperature: true,
	topP: true,
	topK: true,
	minP: true,
	presencePenalty: true,
	repetitionPenalty: true,
	defaultThinkingLevel: true,
	personality: true,
};

// ─── File helpers ─────────────────────────────────────────────────────────────

/** Resolve the preset directory for the active profile. */
export function getPresetsDir(): string {
	return path.join(getAgentDir(), "presets");
}

/**
 * Load a named preset from `<presetsDir>/<name>.yml`.
 * Returns `null` when the file is absent or its contents are invalid.
 */
export async function loadPreset(name: string): Promise<SamplingPreset | null> {
	const filePath = path.join(getPresetsDir(), `${name}.yml`);
	let text: string;
	try {
		text = await Bun.file(filePath).text();
	} catch (err) {
		if (isEnoent(err)) return null;
		logger.warn("preset: failed to read file", { name, error: errorMessage(err) });
		return null;
	}

	let parsed: unknown;
	try {
		parsed = YAML.parse(text);
	} catch (err) {
		logger.warn("preset: failed to parse YAML", { name, error: errorMessage(err) });
		return null;
	}

	if (
		parsed === null ||
		typeof parsed !== "object" ||
		typeof (parsed as Record<string, unknown>).name !== "string" ||
		typeof (parsed as Record<string, unknown>).description !== "string" ||
		typeof (parsed as Record<string, unknown>).settings !== "object" ||
		(parsed as Record<string, unknown>).settings === null
	) {
		logger.warn("preset: invalid structure — expected { name, description, settings }", { name });
		return null;
	}

	return parsed as SamplingPreset;
}

/**
 * List all presets available in the active profile's preset directory.
 * Skips files that fail to parse; sorts by name ascending.
 */
export async function listPresets(): Promise<SamplingPreset[]> {
	const dir = getPresetsDir();
	let files: string[];
	try {
		files = await fs.readdir(dir);
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}

	const presets: SamplingPreset[] = [];
	for (const file of files) {
		if (!file.endsWith(".yml")) continue;
		const name = file.slice(0, -4); // strip .yml
		const preset = await loadPreset(name);
		if (preset !== null) presets.push(preset);
	}
	return presets.sort((a, b) => a.name.localeCompare(b.name));
}

// ─── Apply ────────────────────────────────────────────────────────────────────

/**
 * Apply all recognised keys from `preset.settings` to `settings`.
 * Each entry is validated independently via `setting.accepts()`; invalid or
 * unknown values are skipped with a warning so a corrupt preset can never
 * leave the config half-applied. The caller flushes once after.
 * Returns an array of `"id: value"` strings for confirmation output.
 */
export function applyPreset(preset: SamplingPreset, settings: Settings): string[] {
	const applied: string[] = [];
	for (const [id, value] of Object.entries(preset.settings)) {
		if (!ALLOWED_SETTING_IDS[id]) {
			logger.warn("preset: unknown setting id — skipping", { id });
			continue;
		}
		const setting = lookupSetting(id);
		if (!setting) {
			logger.warn("preset: id not in registry — skipping", { id });
			continue;
		}
		if (!setting.accepts(value)) {
			logger.warn("preset: value rejected by setting — skipping", { id, value });
			continue;
		}
		try {
			setting.set(settings, value);
		} catch (err) {
			logger.warn("preset: write failed — skipping", { id, error: errorMessage(err) });
			continue;
		}
		applied.push(`${id}: ${String(value)}`);
	}
	return applied;
}

// ─── Save ─────────────────────────────────────────────────────────────────────

/**
 * Snapshot all allowed sampling settings and write them to
 * `<presetsDir>/<name>.yml`. Values are read as-is, including `-1` sentinels
 * (provider default). `Bun.write` auto-creates any missing parent directories.
 */
export async function savePreset(name: string, settings: Settings): Promise<void> {
	const presetSettings: Record<string, unknown> = {};
	for (const id of Object.keys(ALLOWED_SETTING_IDS)) {
		const setting = lookupSetting(id);
		if (setting) presetSettings[id] = setting.get(settings);
	}
	const preset: SamplingPreset = { name, description: "Custom preset", settings: presetSettings };
	await Bun.write(path.join(getPresetsDir(), `${name}.yml`), YAML.stringify(preset));
}

// ─── Delete ───────────────────────────────────────────────────────────────────

/**
 * Remove `<presetsDir>/<name>.yml`.
 * Returns `true` on success, `false` when the file does not exist.
 * Rethrows any other filesystem error.
 */
export async function deletePreset(name: string): Promise<boolean> {
	try {
		await fs.unlink(path.join(getPresetsDir(), `${name}.yml`));
		return true;
	} catch (err) {
		if (isEnoent(err)) return false;
		throw err;
	}
}

// ─── Command spec ─────────────────────────────────────────────────────────────

export const BUILTIN_PRESETS_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "preset",
		icon: "compass",
		description: "List, apply, save, or delete a sampling preset",
		acpDescription: "Manage sampling presets",
		acpInputHint: "[list|save <name>|delete <name>|<preset-name>]",
		allowArgs: true,
		subcommands: [
			{ name: "list", description: "List all available presets" },
			{ name: "save", description: "Save current settings as a preset", usage: "<name>" },
			{ name: "delete", description: "Delete a preset", usage: "<name>" },
		],
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);

			// ── list ──────────────────────────────────────────────────────────
			if (!verb || verb === "list") {
				const presets = await listPresets();
				if (presets.length === 0) {
					await runtime.output(
						"No presets found. Use /preset save <name> to create one, or add YAML files to: " + getPresetsDir(),
					);
					return commandConsumed();
				}
				const lines: string[] = ["Available presets:", ""];
				for (const p of presets) {
					lines.push(`  ${p.name} — ${p.description}`);
					const keys = Object.keys(p.settings).filter(k => ALLOWED_SETTING_IDS[k]);
					if (keys.length > 0) {
						lines.push("    " + keys.map(k => `${k}: ${String(p.settings[k])}`).join(", "));
					}
					lines.push("");
				}
				await runtime.output(lines.join("\n").trimEnd());
				return commandConsumed();
			}

			// ── save ──────────────────────────────────────────────────────────
			if (verb === "save") {
				const name = rest.trim();
				if (!name) return usage("Usage: /preset save <name>", runtime);
				if (!/^[\w-]+$/.test(name))
					return usage("Preset name must contain only letters, digits, underscores, or hyphens.", runtime);
				await savePreset(name, runtime.settings);
				await runtime.output(`Preset '${name}' saved to ${path.join(getPresetsDir(), `${name}.yml`)}`);
				return commandConsumed();
			}

			// ── delete ────────────────────────────────────────────────────────
			if (verb === "delete") {
				const name = rest.trim();
				if (!name) return usage("Usage: /preset delete <name>", runtime);
				const deleted = await deletePreset(name);
				if (!deleted) {
					const presets = await listPresets();
					const names = presets.map(p => p.name).join(", ") || "(none)";
					return usage(`Preset '${name}' not found. Available: ${names}`, runtime);
				}
				await runtime.output(`Preset '${name}' deleted.`);
				return commandConsumed();
			}

			// ── apply by name ─────────────────────────────────────────────────
			const presetName = verb;
			const preset = await loadPreset(presetName);
			if (!preset) {
				const presets = await listPresets();
				const names = presets.map(p => p.name).join(", ") || "(none — use /preset save <name> to create one)";
				return usage(`Unknown preset '${presetName}'. Available: ${names}`, runtime);
			}
			const applied = applyPreset(preset, runtime.settings);
			await runtime.settings.flush();
			await runtime.output(`Preset '${presetName}' active${applied.length > 0 ? " — " + applied.join(", ") : ""}`);
			return commandConsumed();
		},
	},
];
