# Epic 13A MCP reference brief

- Upstream: `OpenCoworkAI/open-cowork`, `ec5bd270861fd4531bda44554766b8b5bd009242`
- Candidate paths: `src/main/mcp/mcp-manager.ts`, `mcp-oauth.ts`, `mcp-config-store.ts`
- Licence: MIT root; no source copied.
- Verdict: REFERENCE only.

Potential transport references are stdio, SSE, Streamable HTTP, lifecycle,
health, discovery, timeout and reconnect mechanics. Reject upstream-style
plain secret/header config, renderer commands, inherited unrestricted
environment, automatic package execution and direct tool exposure. Teyrin
requires a Secret Broker, executable trust policy, canonical capability record,
read/write/destructive classification and ActionIntent control before any tool
invocation.
