# Security policy

Report security and privacy issues privately to [security@lefthook.com](mailto:security@lefthook.com). Include the affected version, interface, expected and observed behavior, and a minimal reproduction with fictional data. Omit credentials, listing snapshots and records belonging to another account.

## Hosting and data boundaries

- The host authenticates callers and supplies owner identity. Confirm that the configured REST identity provider resolves an owner for each caller. CLI and stdio MCP use the owner chosen at launch.
- Use the loopback REST endpoint for local testing. Hosts that expose it publicly should configure their own authentication, transport security and request limits.
- Use the HTTP fetcher from an environment with egress controls when callers can submit URLs. Treat fetched pages, redirects and link targets as untrusted input.
- Protect listing stores and backups as application data. Stores can contain observations, URLs and audit events. Raw page snapshots are opt-in and follow the host's retention policy.
