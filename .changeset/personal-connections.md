---
"edmund-harness": minor
---

People can connect an MCP server of their own, with their own login.

- Someone texts the address of an MCP server ("connect my Linear: https://mcp.linear.app/mcp"). `connect_mcp` answers with a link; they sign in on the service's own page, the page says it is connected, and the conversation is woken with what the server offers. From its next turn that one DM has the server's tools as `mcp__acct-<name>__*`. `list_connections` and `disconnect_mcp` manage them.
- A connection belongs to the conversation it was made in. No other conversation's worker is started with it, groups and guests cannot make one, and "erase everything" on the portal deletes it with its saved login.
- Works for any server that lets a client register itself (14 of 18 measured) or asks for no login. A server that only accepts apps it issued credentials to needs them in `[connections.clients]`; until then the tool says so.
- The worker reaches the server through a bridge process that renews the login as needed, answers the tool list without waiting on the server, bounds long results, and tells the model to send a fresh link when a login has died.
- Every address a server names (its metadata, its token endpoint) is checked before it is called, and a token is sent only to the connection's own origin. `[connections] allow_private_hosts` opens the local network for a server on it.
- New `[connections]` section in the config. Sign-in needs `[dashboard] external_url` to be a public https address.
