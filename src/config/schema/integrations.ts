import { z } from "zod";

/** The optional packages. Each package checks its own section in its config.ts; here it is only let through. */
export const integrations = {
  /**
   * Integrations (plugins). The harness core is complete without any of them;
   * each lives in its own package under `integrations/<name>/` with a
   * `manifest.yaml` declaring its tools, instructions, access rules, and
   * daemon runtime.
   *
   * `config_file` points at the operator-owned store that says which installed
   * integrations this deployment actually runs. Per-integration settings stay
   * in their own `config.toml` sections (e.g. [mirror], [printer]) — the YAML
   * governs presence and access, not tuning.
   */
  integrations: z
    .object({
      enabled: z.boolean().default(true),
      /** Directory scanned for integration packages, relative to repo root. */
      dir: z.string().default("./integrations"),
      /** Operator store of which integrations run here + access overrides. */
      config_file: z.string().default("./integrations/integrations-config.yaml"),
    })
    .prefault({}),
  /** `[cloudflare]` — owned by integrations/cloudflare-browser/config.ts. */
  cloudflare: z.unknown().optional(),
  /** `[kitchen]` — owned by integrations/kitchen/config.ts. */
  kitchen: z.unknown().optional(),
  /** `[printer]` — owned by integrations/printer/config.ts. */
  printer: z.unknown().optional(),
  /** `[pixelbar]` — owned by integrations/pixelbar/config.ts. */
  pixelbar: z.unknown().optional(),
  /** `[grok_cli]` — owned by integrations/grok-cli/config.ts. */
  grok_cli: z.unknown().optional(),
  /** `[radaromega]` — owned by integrations/radaromega/config.ts. Kept opaque
   *  here so the integration can be deleted without editing this schema. */
  radaromega: z.unknown().optional(),
  /**
   * Smart mirror — a Raspberry Pi behind a one-way mirror running the
   * constellation "mirror" variant. The daemon connects OUT to the Pi's
   * mirror bridge WebSocket; voice turns run through a dedicated
   * `mirror:pi-4` session; widget state is durable here in mirror.db and
   * pushed to the Pi on every (re)connect. All keys/intelligence stay on
   * this Mac — the Pi is only a display + microphone.
   * `[mirror]` — owned by integrations/mirror/config.ts.
   */
  mirror: z.unknown().optional(),
};
