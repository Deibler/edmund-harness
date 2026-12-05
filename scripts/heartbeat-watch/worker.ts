/**
 * The watch outside the Mac, deployed as a Cloudflare Worker
 * (`scripts/heartbeat-watch/deploy.ts`). The daemon never imports it.
 *
 * The daemon posts a beat every few minutes (`src/alerts/heartbeat.ts`). A
 * Durable Object keeps the last one and sets an alarm for the moment the
 * silence would have gone on too long; every beat moves the alarm. When the
 * alarm fires, the operator gets one text. The first beat after that sends
 * one more, saying how long it was quiet.
 *
 * Why outside: auto-login brings the daemon back after a reboot, but a Mac
 * that hangs without rebooting, or whose console another user has taken,
 * stops the daemon with nothing on the machine left to say so.
 *
 * A request without the shared secret is answered 404, as if nothing were
 * here.
 */

interface Storage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  setAlarm(atMs: number): Promise<void>;
}

interface DurableState {
  storage: Storage;
}

interface DurableNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export interface WatchEnv {
  WATCH: DurableNamespace;
  /** Sent by the daemon as a bearer token. */
  BEAT_SECRET: string;
  TWILIO_ACCOUNT_SID: string;
  TWILIO_KEY_SID: string;
  TWILIO_KEY_SECRET: string;
  /** The operator's number. */
  SMS_TO: string;
  SMS_FROM?: string;
  MESSAGING_SERVICE_SID?: string;
  /** What the texts call the assistant. */
  NAME?: string;
  /** Minutes without a beat before the operator is texted. */
  SILENT_MINUTES?: string;
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;
type Beat = { atMs: number; pid: number | null };
type Text = { atMs: number; kind: "silent" | "back"; ok: boolean; error?: string };

/** After a text that did not go, the alarm tries again this much later. */
export const RETRY_MS = 5 * 60_000;
const DEFAULT_SILENT_MINUTES = 15;

export default {
  async fetch(request: Request, env: WatchEnv): Promise<Response> {
    const { pathname } = new URL(request.url);
    const known =
      (request.method === "POST" && pathname === "/beat") ||
      (request.method === "GET" && (pathname === "/status" || pathname === "/check"));
    if (!known || !(await authorized(request, env.BEAT_SECRET))) {
      return new Response("not found", { status: 404 });
    }
    return env.WATCH.get(env.WATCH.idFromName("watch")).fetch(request);
  },
};

export class Watch {
  private readonly fetcher: Fetcher;
  private readonly now: () => number;

  constructor(
    private readonly state: DurableState,
    private readonly env: WatchEnv,
    deps: { fetch?: Fetcher; now?: () => number } = {},
  ) {
    this.fetcher = deps.fetch ?? ((input, init) => fetch(input, init));
    this.now = deps.now ?? Date.now;
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/status") return Response.json(await this.status());
    if (pathname === "/check") return Response.json(await this.checkTwilio());
    return this.beat(request);
  }

  private async beat(request: Request): Promise<Response> {
    const storage = this.state.storage;
    const now = this.now();
    let pid: number | null = null;
    try {
      const body = (await request.json()) as { pid?: unknown };
      if (typeof body.pid === "number") pid = body.pid;
    } catch {
      // A beat with no body is still a beat.
    }
    await storage.put("beat", { atMs: now, pid } satisfies Beat);
    await storage.setAlarm(now + this.silentMs());

    const silentSince = await storage.get<number>("silentSinceMs");
    if (silentSince !== undefined) {
      const ok = await this.text(
        "back",
        `${this.name()} is back, after ${minutes(now - silentSince)} quiet.`,
      );
      // Kept when the text did not go, so the next beat tries again.
      if (ok) await storage.delete("silentSinceMs");
    }
    return new Response(null, { status: 204 });
  }

  async alarm(): Promise<void> {
    const storage = this.state.storage;
    const now = this.now();
    const beat = await storage.get<Beat>("beat");
    if (!beat) return;
    if ((await storage.get<number>("silentSinceMs")) !== undefined) return;
    const quietMs = now - beat.atMs;
    if (quietMs < this.silentMs()) {
      // A beat landed after this alarm was set and moved the deadline.
      await storage.setAlarm(beat.atMs + this.silentMs());
      return;
    }
    const ok = await this.text(
      "silent",
      `${this.name()} has not checked in for ${minutes(quietMs)}. The Mac may be hung, asleep or offline.`,
    );
    if (ok) await storage.put("silentSinceMs", beat.atMs);
    else await storage.setAlarm(now + RETRY_MS);
  }

  private async status(): Promise<Record<string, unknown>> {
    const storage = this.state.storage;
    return {
      beat: (await storage.get<Beat>("beat")) ?? null,
      silentSinceMs: (await storage.get<number>("silentSinceMs")) ?? null,
      lastText: (await storage.get<Text>("lastText")) ?? null,
      silentMinutes: this.silentMs() / 60_000,
    };
  }

  /** Whether the Twilio credentials are accepted, without sending anything. */
  private async checkTwilio(): Promise<{ ok: boolean; status: number }> {
    const res = await this.fetcher(
      `https://api.twilio.com/2010-04-01/Accounts/${this.env.TWILIO_ACCOUNT_SID}.json`,
      { headers: { Authorization: this.basicAuth() } },
    );
    return { ok: res.ok, status: res.status };
  }

  private async text(kind: Text["kind"], body: string): Promise<boolean> {
    const form = new URLSearchParams({ To: this.env.SMS_TO, Body: body });
    if (this.env.MESSAGING_SERVICE_SID)
      form.set("MessagingServiceSid", this.env.MESSAGING_SERVICE_SID);
    else form.set("From", this.env.SMS_FROM ?? "");
    let ok = false;
    let error: string | undefined;
    try {
      const res = await this.fetcher(
        `https://api.twilio.com/2010-04-01/Accounts/${this.env.TWILIO_ACCOUNT_SID}/Messages.json`,
        {
          method: "POST",
          headers: {
            Authorization: this.basicAuth(),
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
        },
      );
      ok = res.ok;
      if (!ok) error = `twilio ${res.status}: ${(await res.text()).slice(0, 200)}`;
    } catch (err) {
      error = (err as Error).message;
    }
    await this.state.storage.put("lastText", {
      atMs: this.now(),
      kind,
      ok,
      ...(error ? { error } : {}),
    } satisfies Text);
    return ok;
  }

  private basicAuth(): string {
    return `Basic ${btoa(`${this.env.TWILIO_KEY_SID}:${this.env.TWILIO_KEY_SECRET}`)}`;
  }

  private silentMs(): number {
    const n = Number(this.env.SILENT_MINUTES);
    return (Number.isFinite(n) && n > 0 ? n : DEFAULT_SILENT_MINUTES) * 60_000;
  }

  private name(): string {
    return this.env.NAME?.trim() || "The assistant";
  }
}

function minutes(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 120) return `${m} minute${m === 1 ? "" : "s"}`;
  const h = Math.floor(m / 60);
  return `${h} h ${m % 60} min`;
}

/** The bearer token against the secret, compared as digests in constant time. */
async function authorized(request: Request, secret: string): Promise<boolean> {
  const header = request.headers.get("authorization") ?? "";
  if (!secret || !header.startsWith("Bearer ")) return false;
  const digest = async (s: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([digest(header.slice(7)), digest(secret)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}
