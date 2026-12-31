/**
 * Read/write config.toml for the dashboard.
 *
 * Read: parse with smol-toml, run through ConfigSchema, mask every secret
 * (src/config/secrets.ts) so credentials never leave the server.
 * Write: validate the merged object, stringify with smol-toml, and replace the
 * file whole, keeping a timestamped backup of each save (src/util/replace-with-backup.ts).
 *
 * The file is written in the shared layout (src/config/layout.ts): sections
 * grouped by how often they change, each with its note. Comments a person
 * wrote inside a section are lost on save (smol-toml has no comment-keeping
 * round-trip); the notes block at the top of the file is kept.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { checkPromptSections } from "../../../src/config/audiences.ts";
import { ConfigSchema } from "../../../src/config/config.ts";
import { formatChecked, machineNotes } from "../../../src/config/layout.ts";
import { maskSecrets } from "../../../src/config/secrets.ts";
import { replaceWithBackup } from "../../../src/util/replace-with-backup.ts";

const CONFIG_PATH = resolve(import.meta.dir, "../../../config.toml");

export type MaskedConfig = Record<string, unknown>;

export function readConfigRaw(): Record<string, unknown> {
  const raw = readFileSync(CONFIG_PATH, "utf8");
  return parseToml(raw) as Record<string, unknown>;
}

export function readConfigMasked(): MaskedConfig {
  const parsed = readConfigRaw();
  // Round-trip through zod to fill defaults and reject malformed state.
  const validated = ConfigSchema.parse(parsed) as Record<string, unknown>;
  return maskSecrets(validated) as MaskedConfig;
}

/**
 * Merge top-level + secret updates into the file and persist atomically.
 *
 * `next`: full config object (as received from the client). Any secret whose
 * value starts with "•••" is treated as "unchanged" and replaced with the
 * current on-disk value — the UI never learns the secret, so it can't echo
 * it back, so we have to reconstruct it here.
 */
export async function writeConfig(next: Record<string, unknown>): Promise<{ backupPath: string }> {
  const current = readConfigRaw();
  const merged = deepMergeWithSecrets(current, next);
  // Preserve any externally-set pin_hash if the client sent "•••".
  const mergedDash = (merged.dashboard ?? {}) as Record<string, unknown>;
  const currentDash = (current.dashboard ?? {}) as Record<string, unknown>;
  if (typeof mergedDash.pin_hash === "string" && mergedDash.pin_hash.startsWith("•")) {
    mergedDash.pin_hash = currentDash.pin_hash ?? "";
  }
  merged.dashboard = mergedDash;

  // Validate — throws on bad values; caller will surface the error.
  checkPromptSections(ConfigSchema.parse(merged));

  return { backupPath: replaceWithBackup(CONFIG_PATH, serializeToml(merged)) };
}

export function serializeToml(obj: Record<string, unknown>): string {
  const notes = existsSync(CONFIG_PATH) ? machineNotes(readFileSync(CONFIG_PATH, "utf8")) : [];
  return formatChecked(obj, notes);
}

/**
 * Recursively merge `next` onto `base`. Any string at a `keys.*` path whose
 * value starts with "•" is dropped (preserve base). This matches the mask
 * read path: the UI echoes back masked secrets by default; we treat that as
 * "don't change."
 */
export function deepMergeWithSecrets(base: unknown, next: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = { ...((base as Record<string, unknown>) ?? {}) };
  const nextObj = (next as Record<string, unknown>) ?? {};
  for (const [k, v] of Object.entries(nextObj)) {
    if (Array.isArray(v)) {
      out[k] = mergeArrayWithSecrets(out[k], v);
    } else if (v && typeof v === "object") {
      out[k] = deepMergeWithSecrets(out[k], v);
    } else if (k && typeof v === "string" && v.startsWith("•")) {
      // secret placeholder — keep existing base value
      // (no-op; out[k] already has base value)
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Arrays used to be replaced wholesale, which was fine while nothing inside
 * one was masked. `[[guest_campaigns]]` carries a key per element, so a
 * masked element has to be merged with the element at the same index of the
 * on-disk array or the mask would be written over the real key. Elements
 * beyond the on-disk length are taken as sent.
 */
function mergeArrayWithSecrets(base: unknown, next: unknown[]): unknown[] {
  const baseArr = Array.isArray(base) ? base : [];
  return next.map((item, i) => {
    const prior = baseArr[i];
    if (Array.isArray(item)) return mergeArrayWithSecrets(prior, item);
    if (item && typeof item === "object") return deepMergeWithSecrets(prior, item);
    if (typeof item === "string" && item.startsWith("•")) return prior ?? item;
    return item;
  });
}
