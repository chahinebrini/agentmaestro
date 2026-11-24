# Security

Please report vulnerabilities through GitHub's private vulnerability reporting
("Report a vulnerability" on the Security tab), not in a public issue.

## What to expect from the hub

- By default the hub listens on 127.0.0.1 and has **no login**. Every program
  on your machine can read and write the project's tasks and team.
- `--host 0.0.0.0` makes it reachable from the network, **still without a login
  and without encryption**. Use it only on a network you trust.
- The remote listener on 127.0.0.1:4378 requires a password. It starts only when
  `AGENTMAESTRO_REMOTE_PASSWORD` is set and is meant for a TLS reverse proxy.
- Requests with an unknown `Host` and cross-site writes from browsers are
  rejected. Add host names with `AGENTMAESTRO_ALLOWED_HOSTS` (comma-separated).
  This protects against web pages, not against other programs.
- Commands never write to a hub that was merely found on the network. They use
  `--server`, `AGENTMAESTRO_SERVER`, the project's `serverUrl`, or the running hub of the
  same project. `AGENTMAESTRO_DISCOVERY=1` allows switching to a discovered hub
  when the configured one is unreachable.
- Agent names are labels, not identities. The review gate checks the order of
  states, it does not stop someone with access from calling `task done`.
- Task texts, messages and handoffs are read by coding agents. Treat whoever can
  write to the hub as someone who can give instructions to your agents.
