import { z } from "zod";

/** The machine it runs on: files, limits, logs, the watch and the dashboard. */
export const host = {
  paths: z
    .object({
      chat_db: z.string().default("~/Library/Messages/chat.db"),
      data_dir: z.string().default("./data"),
      /** Every log: the operational log, the channels, and what launchd captures. */
      logs_dir: z.string().default("./logs"),
    })
    .default({ chat_db: "~/Library/Messages/chat.db", data_dir: "./data", logs_dir: "./logs" }),
  resources: z
    .object({
      /** Start releasing reconstructable caches and idle workers here. */
      memory_soft_mb: z.number().int().positive().default(4096),
      /** Gracefully recycle the launchd daemon after a sustained breach. */
      memory_hard_mb: z.number().int().positive().default(7168),
      sample_seconds: z.number().int().min(5).default(15),
      sustained_samples: z.number().int().min(2).default(3),
      restart_on_hard_limit: z.boolean().default(true),
    })
    .refine((v) => v.memory_soft_mb < v.memory_hard_mb, {
      message: "resources.memory_soft_mb must be below memory_hard_mb",
    })
    .prefault({}),
  /** How long logs are kept and how large they may grow (src/util/log-files.ts). */
  logs: z
    .object({
      /** Days a channel file or a rotated day of daemon.log is kept. */
      retention_days: z.number().int().min(1).default(30),
      /** Days a file stays plain text before it is compressed. */
      compress_after_days: z.number().int().min(1).default(2),
      /** Everything under logs/ except the archive stays below this. */
      max_total_mb: z.number().int().min(50).default(2048),
      /** A log launchd or a tunnel appends to is archived and emptied past this. */
      capture_max_mb: z.number().int().min(1).default(20),
      /** How often memory, CPU, GPU, disk and the process tree are sampled. 0 turns it off. */
      resource_sample_seconds: z.number().int().min(0).default(60),
    })
    .prefault({}),
  /**
   * The security watch (src/watch/): every tool call a worker makes is put
   * through a set of tripwires, and one that trips is reviewed by a small
   * model before or after it runs.
   */
  watch: z
    .object({
      /**
       *   "off"      no hook on workers, nothing recorded.
       *   "observe"  everything is recorded, judged and alerted on, and
       *              nothing is stopped. The way to try it on a new machine.
       *   "enforce"  calls that cannot be undone wait for the judge, and
       *              what is judged serious is refused and contained.
       */
      mode: z.enum(["off", "observe", "enforce"]).default("observe"),
      /** The model that reviews a trip. Measured at 2.1 to 2.5 s a verdict (2026-11-25). */
      judge_model: z.string().default("claude-haiku-5-5"),
      /** How long a held call waits for a verdict before it is let through, flagged. */
      hold_seconds: z.number().min(1).max(15).default(6),
      /** Shares and tunnels expire within this unless the operator approved longer. */
      max_share_days: z.number().int().min(1).default(30),
    })
    .prefault({}),
  alerts: z
    .object({
      /** Where to deliver operator alerts (auth failures, runner crashes, etc.). Phone/email. Empty = alerts disabled. */
      operator_handle: z.string().default(""),
      /** Minimum minutes between alerts with the same error signature. Prevents spam during persistent outages. */
      min_interval_minutes: z.number().int().positive().default(30),
    })
    .default({ operator_handle: "", min_interval_minutes: 30 }),
  /**
   * The watch outside this Mac (`scripts/heartbeat-watch/`): a beat every few
   * minutes to a Cloudflare Worker, which texts the operator when they stop.
   * `bun scripts/heartbeat-watch/deploy.ts` deploys it and fills this in.
   */
  heartbeat: z
    .object({
      /** The Worker's address. Empty = no beats. */
      url: z.string().default(""),
      /** Shared with the Worker, sent as a bearer token. */
      secret: z.string().default(""),
      /** Minutes between beats; well under the Worker's silence limit (15). */
      every_minutes: z.number().int().positive().max(10).default(5),
    })
    .default({ url: "", secret: "", every_minutes: 5 }),
  dashboard: z
    .object({
      /** HTTP port for the local dashboard server. */
      port: z.number().int().positive().default(4747),
      /** Bind address. "127.0.0.1" = this Mac only (default); "0.0.0.0" = every interface, which puts a PIN-gated http UI on your LAN. */
      bind: z.string().default("127.0.0.1"),
      /** Bun.password.hash of the dashboard PIN. Set via `bun run dashboard:set-pin <pin>`. Empty = dashboard refuses logins. */
      pin_hash: z.string().default(""),
      /** How long a login cookie stays valid. */
      session_days: z.number().int().positive().default(30),
      /**
       * Public base URL (e.g. https://edmund.example.com) used when tools build
       * links that the user opens on their phone. Set this if you've put a
       * tunnel (cloudflared, ngrok, tailscale funnel) in front of the
       * dashboard; otherwise tools fall back to http://<LAN-IP>:<port> which
       * only works when the phone is on the same network as the host Mac.
       */
      external_url: z.string().default(""),
      /** Public-only listener: serves ONLY the token-gated user routes
       *  (/u portal, /pay) with a 404 for everything else. Bound to
       *  127.0.0.1 — reachable exclusively through the cloudflared tunnel
       *  (scripts/setup-portal-tunnel.sh). The PIN dashboard/API/SPA stay
       *  on `port` and are never exposed. */
      public_port: z.number().int().positive().default(4749),
      /** Path of the Texts app, the window onto the dashboard's /texts page
       *  (native/texts-app/build.sh builds it and prints the path). When set,
       *  the dashboard opens it, in the background, each time it starts: the
       *  SMS line's window is then there whenever the harness is. Empty, the
       *  app is only ever opened by hand. A leading `~/` is the home folder. */
      texts_app: z.string().default(""),
    })
    .default({
      port: 4747,
      bind: "127.0.0.1",
      pin_hash: "",
      session_days: 30,
      external_url: "",
      public_port: 4749,
      texts_app: "",
    }),
};
