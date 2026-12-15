## T-005 — Harden MCP server process lifecycle

Make MCP server shutdown robust beyond the graceful `session_shutdown` path,
so stdio server processes (and their grandchildren) cannot outlive pi.

Background: while investigating orphaned `rea mcp` processes on 2026-12-14,
found that pi-mcp only cleans up children via `pi.on("session_shutdown")`
(index.ts). Unclean pi exits (crash, SIGHUP on SSH disconnect, signals pi
doesn't handle gracefully) leave spawned servers alive until they notice
closed stdio. Separately, `rea` spawns a Ghidra JVM during analysis; killing
the direct child only can orphan the JVM.

## Dependencies
- None (upstream delegate fix tracked separately; not a blocker)

## Acceptance criteria
- [ ] `process.on("exit")` handler synchronously SIGKILLs all live stdio
      children (sync calls only inside exit handlers) — ON HOLD per user
- [ ] SIGTERM/SIGHUP handlers kill children before pi exits — ON HOLD per user
- [ ] stdio children spawned in their own process group
      (`detached: true`) and terminated via `process.kill(-pid)` — ON HOLD per user
- [x] `/mcp` output shows each server's child PID and uptime
      (done 2026-12-15: `processDetail()`/`formatUptime()` in index.ts;
      `McpClient.serverPid`/`serverSpawnedAt` getters; `Transport` gained
      optional `pid?()`/`spawnedAt?()`; shown in `/mcp` status, the
      session_start summary and the `/mcp logs` header)
- [x] smoke-test.mjs: spawn via transport, close, assert child (and group)
      dead within ~3 s (done 2026-12-15: "transport lifecycle checks" block;
      passes — child reaped ~100 ms after close)
- [ ] README notes the known pi-task-delegation interaction — ON HOLD per user

### Next
Await user decision on the on-hold items (1: unclean-exit cleanup,
2: process-group kill, 5: README note). Convention research done — see Notes.

### Notes
- Findings from 2026-12-14 investigation:
  - On this system Node `spawn({ stdio: "pipe" })` children show AF_UNIX
    socketpair fds — normal, not a different spawn path.
  - Multiple `rea mcp` processes under one pi were caused by pi-task-delegation
    child AgentSessions re-running extension factories; `AgentSession.dispose()`
    never emits `session_shutdown`. Bug report relayed upstream; fix pending.
  - When the parent pi exited, all children died (main-instance
    `session_shutdown` ran); no orphans reparented to init.
  - test-server.mjs exits cleanly on stdin EOF (readline close).
- Structural alternative (lockfile + idle-timeout shared server daemon) would
  eliminate leaks and cost entirely but changes lifecycle semantics;
  out of scope unless revisited later.
- Convention research for items 1/2 (2026-12-15, official MCP TypeScript SDK
  v2.4.0 client StdioClientTransport, read from rea-agents' node_modules):
  - Normal teardown: graceful escalation stdin.end() → SIGTERM → SIGKILL
    with timeouts (close(): 2 s + 2 s; internal _dispose(): signal-first,
    1 s, awaits `exit` not `close` so a helper holding the pipes can't block
    disposal). Our stdio-transport already matches this convention.
  - Process trees: SDK kills the direct child only — no `detached`, no
    process-group kill, no tree-kill. Servers are expected to manage their
    own children (and exit on stdin close). The Node idiom for trees is
    `detached: true` + `process.kill(-pid)` (tree-kill-style tools), but it
    kills intentional daemon helpers and changes terminal-signal semantics.
  - Abnormal parent death: no userspace convention survives SIGKILL; tools
    rely on stdio EOF (observed: rea exits when pi dies) and optionally
    best-effort `process.on("exit")`/signal hooks (common in dev
    orchestrators, not in the MCP SDK).
  - Conclusion: item 1 is a cheap best-effort addition beyond SDK
    convention; item 2 departs from it and risks misbehaving with servers
    that spawn daemon helpers — decision needed from maintainer/user.
- Testing note: `pi -e ./index.ts` clashes with the installed pi-mcp package
  (settings.json) — duplicate tool registration aborts the run. Use
  `pi -ne -e ./index.ts` (discovery off, explicit -e kept) to test the dev
  copy. Print mode drops `/mcp` status notifies; verify via `/mcp logs <name>`
  temp file instead.