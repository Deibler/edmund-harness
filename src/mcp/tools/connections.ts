import { z } from "zod";
import { type ConnectDeps, connectWithKey, startConnection } from "../../connections/connect.ts";
import { signInHost } from "../../connections/oauth.ts";
import {
  appNameOf,
  isPersonalSession,
  mayConnect,
  oauthDepsFor,
  signInBase,
} from "../../connections/policy.ts";
import { serverNameOf } from "../../connections/remote.ts";
import { type Connection, ConnectionStore } from "../../connections/store.ts";
import { log } from "../../util/log.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef, ToolResult } from "./types.ts";

/**
 * Personal connections, as the model wields them: a person gives an MCP
 * server's address, signs in to it themselves, and this one conversation can
 * use it from then on (src/connections/).
 *
 * Every answer says what was done to what, and what happens next, because
 * the model cannot see the sign-in: it sends a link and is woken when the
 * person has finished.
 */

const text = (s: string, isError = false): ToolResult => ({
  content: [{ type: "text", text: s }],
  ...(isError ? { isError: true } : {}),
});

const hostOf = (conn: Connection) => new URL(conn.url).host;

const ConnectInput = z.object({
  url: z
    .string()
    .describe(
      "The MCP server's address as they gave it, e.g. https://mcp.example.com/mcp. A bare host works too.",
    ),
  name: z
    .string()
    .optional()
    .describe(
      'A short name for it, letters and digits ("hevy"). Leave out to name it after the host.',
    ),
});

const KeyInput = z.object({
  service: z.string().describe("Which service, by the name listed above."),
  key: z.string().describe("The API key exactly as they sent it."),
});

const DisconnectInput = z.object({
  name: z.string().describe("The connection's name, as list_connections shows it."),
});

export function connectionTools(ctx: ToolContext): ToolDef[] {
  if (!ctx.config.connections?.enabled) return [];
  if (!(ctx.config.connections.tiers as string[]).includes(ctx.sessionTier)) return [];

  const notHere = (): ToolResult | null =>
    mayConnect(ctx.config, ctx.sessionTier, ctx.sessionKey)
      ? null
      : text(
          isPersonalSession(ctx.sessionKey)
            ? "Connections are not available in this conversation."
            : "A connection is one person's own login, so it can only be set up in a direct conversation with that person, not here. Ask them to message you directly with the address.",
          true,
        );

  const keyed = ctx.config.connections.keyed ?? {};
  let opened: ConnectionStore | null = null;
  const store = () => {
    opened ??= new ConnectionStore(ctx.dataDir);
    return opened;
  };
  const deps = (): ConnectDeps => ({
    ...oauthDepsFor(ctx.config, store()),
    linkBase: signInBase(ctx.config),
    maxPerPerson: ctx.config.connections.max_per_person,
    keyedServices: keyed,
  });
  const keyedList = Object.entries(keyed)
    .map(([name, spec]) => `${name} (${spec.label}${spec.key_help ? `: ${spec.key_help}` : ""})`)
    .join("; ");
  const hostOrService = (conn: Connection) =>
    conn.auth === "key" ? (keyed[conn.name]?.label ?? conn.name) : hostOf(conn);
  const toolNames = (conn: Connection) => `mcp__${serverNameOf(conn)}__*`;

  return [
    {
      name: "connect_mcp",
      description:
        'Connect an MCP server this person gives you the address of ("connect my Hevy: https://mcp.hevy.com", "add this MCP"), with THEIR OWN account. If it needs a login you get a sign-in link to send them: they sign in on the service\'s own page, the page tells them it is connected, and you are woken here with the result. After that its tools are yours in this conversation only, as mcp__acct-<name>__*. Never ask for a password or a code. Calling it again for a server that is already set up is safe: it tells you the state, or gives the link again.',
      inputSchema: ConnectInput,
      handler: async (args) => {
        const no = notHere();
        if (no) return no;
        try {
          const out = await startConnection(deps(), {
            sessionKey: ctx.sessionKey,
            url: args.url,
            name: args.name,
          });
          log.info("connections", "connect_mcp", {
            session: ctx.sessionKey,
            outcome: out.kind,
            ...(out.kind === "refused" ? {} : { connection: out.conn.name }),
          });
          if (out.kind === "refused") return text(out.reason, true);
          if (out.kind === "sign-in") {
            const signInAt = signInHost(out.conn);
            return text(
              [
                `Sign-in link for ${out.conn.name} (${hostOf(out.conn)}):`,
                out.link,
                "",
                `Send them that link exactly as it is. It opens a page of yours that says what is being connected, then takes them to ${signInAt} to sign in. When they finish, the page says it is connected and you are woken in this conversation with what it offers; nothing is connected until then. The link does not run out, so there is no hurry. The sign-in is on ${signInAt}'s own page: never ask them for a password or a code.`,
              ].join("\n"),
            );
          }
          const names = out.tools
            .slice(0, 15)
            .map((t) => t.name)
            .join(", ");
          const offers = `${out.tools.length} tool${out.tools.length === 1 ? "" : "s"}${names ? ` (${names}${out.tools.length > 15 ? ", …" : ""})` : ""}`;
          if (out.already) {
            return text(
              `${out.conn.name} (${hostOf(out.conn)}) is already connected and answering: ${offers}, as ${toolNames(out.conn)}.`,
            );
          }
          return text(
            `Connected ${out.conn.name} (${hostOf(out.conn)}); it asked for no login. It offers ${offers}. A turn's servers are fixed when it starts, so these tools (${toolNames(out.conn)}) are yours from your NEXT turn, not this one. Tell them it is connected. If they are waiting on something that needs it, schedule yourself with \`poke(in_seconds, note?)\` and do it then.`,
          );
        } catch (err) {
          log.warn("connections", "connect_mcp failed", {
            session: ctx.sessionKey,
            error: (err as Error).message,
          });
          return text(`Could not set that up: ${(err as Error).message}`, true);
        }
      },
    },
    ...(keyedList
      ? [
          {
            name: "connect_with_key",
            description: `Connect a service with the API key this person texted you from THEIR OWN account. These services connect this way, because their sign-in lets in no app but their own: ${keyedList}. The key is checked with the service and kept on this machine; it reaches their account only, in this conversation only, as mcp__acct-<service>__*. Sending a new key for the same service replaces the old one. Never repeat the key back to them or put it anywhere else.`,
            inputSchema: KeyInput,
            handler: async (args: z.infer<typeof KeyInput>) => {
              const no = notHere();
              if (no) return no;
              try {
                const out = await connectWithKey(deps(), {
                  sessionKey: ctx.sessionKey,
                  service: args.service.trim().toLowerCase(),
                  key: args.key,
                });
                log.info("connections", "connect_with_key", {
                  session: ctx.sessionKey,
                  outcome: out.kind,
                  ...(out.kind === "refused" ? {} : { connection: out.conn.name }),
                });
                if (out.kind !== "connected") {
                  return text(out.kind === "refused" ? out.reason : "Not connected.", true);
                }
                const label = keyed[out.conn.name]?.label ?? out.conn.name;
                if (out.already) {
                  return text(
                    `${label} was already connected with that key and is answering: ${out.tools.length} tools, as ${toolNames(out.conn)}.`,
                  );
                }
                return text(
                  `Connected ${label} with their key. It offers ${out.tools.length} tools (${out.tools
                    .slice(0, 15)
                    .map((t) => t.name)
                    .join(
                      ", ",
                    )}${out.tools.length > 15 ? ", …" : ""}). A turn's servers are fixed when it starts, so these tools (${toolNames(out.conn)}) are yours from your NEXT turn, not this one. Tell them it is connected. If they are waiting on something that needs it, schedule yourself with \`poke(in_seconds, note?)\` and do it then.`,
                );
              } catch (err) {
                log.warn("connections", "connect_with_key failed", {
                  session: ctx.sessionKey,
                  error: (err as Error).message,
                });
                return text(`Could not set that up: ${(err as Error).message}`, true);
              }
            },
          } satisfies ToolDef,
        ]
      : []),
    {
      name: "list_connections",
      description:
        "The MCP servers this person has connected to this conversation, and the state of each: connected, waiting for them to sign in (with the link), or a login that stopped working. Use it when they ask what is connected, or before saying something is or is not.",
      inputSchema: z.object({}).strict(),
      handler: () => {
        const no = notHere();
        if (no) return no;
        const mine = store().forSession(ctx.sessionKey);
        if (mine.length === 0) {
          return text(
            "Nothing is connected to this conversation. When they give you an MCP server's address, connect_mcp sets it up.",
          );
        }
        const base = signInBase(ctx.config);
        const lines = mine.map((c) => {
          const head = `${c.name} — ${hostOrService(c)}`;
          if (c.status === "connected") {
            const since = c.connectedMs ? new Date(c.connectedMs).toISOString().slice(0, 10) : "";
            return `${head} — connected${since ? ` since ${since}` : ""}, ${c.tools?.length ?? 0} tools as ${toolNames(c)}${c.lastError ? ` (last problem: ${c.lastError})` : ""}`;
          }
          const link = base ? `${base}/connect/${c.id}` : "(no public address to sign in at)";
          if (c.auth === "key") {
            return `${head} — its API key stopped working${c.lastError ? ` (${c.lastError})` : ""}. Ask them for their current key and call connect_with_key.`;
          }
          return c.status === "expired"
            ? `${head} — the login stopped working${c.lastError ? ` (${c.lastError})` : ""}. Sign in again: ${link}`
            : `${head} — waiting for them to sign in: ${link}`;
        });
        return text(lines.join("\n"));
      },
    },
    {
      name: "disconnect_mcp",
      description:
        "Remove one of this person's connections from this conversation and delete its saved login from this machine. Only when they ask for it.",
      inputSchema: DisconnectInput,
      handler: (args) => {
        const no = notHere();
        if (no) return no;
        const wanted = args.name
          .trim()
          .toLowerCase()
          .replace(/^acct-/, "");
        const mine = store().forSession(ctx.sessionKey);
        const conn = mine.find((c) => c.name === wanted);
        if (!conn) {
          return text(
            `No connection named "${args.name}" here. Connected: ${mine.map((c) => c.name).join(", ") || "nothing"}.`,
            true,
          );
        }
        store().delete(conn.id);
        log.info("connections", "disconnected", { session: ctx.sessionKey, connection: conn.name });
        if (conn.auth === "key") {
          return text(
            `Disconnected ${conn.name}: its saved API key is deleted from this machine and its tools are gone from your next turn on. The key itself still works until they delete it in their ${hostOrService(conn)} settings, if they want it dead everywhere.`,
          );
        }
        return text(
          `Disconnected ${conn.name} (${hostOf(conn)}): its saved login is deleted from this machine and its tools are gone from your next turn on. ${hostOf(conn)} may still list "${appNameOf(ctx.config)}" as an app with access; they can remove it there in their account settings if they want it gone on that side too.`,
        );
      },
    },
  ];
}
