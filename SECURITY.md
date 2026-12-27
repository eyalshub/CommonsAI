# Security

Commons holds your provider keys and records your conversations, so its security model is deliberately small: everything stays on one machine, under one user.

## Model

- **Loopback only.** The gateway, the tool server and the dashboard listen on `127.0.0.1` and refuse any other address. Containers reach them through `host.docker.internal`.
- **In Docker** the process listens on `0.0.0.0` *inside* the container (the image sets `COMMONS_BIND`, and logs a warning), because a container's loopback is not reachable from the host. `compose.yaml` publishes the port to the host's `127.0.0.1` only, so nothing on your network can reach it. If you publish it on all interfaces yourself (`-p 4000:4000`), the gateway answers anyone on your network with your provider keys: don't. The container runs as a non-root user and keeps its state in one volume.
- **Keys live in the environment.** `commons.yaml` names them as `$NAME`; they are read at start and never written to the database, the JSONL files, the logs or the dashboard.
- **Client credentials stop at the edge.** The key a client sends is dropped and replaced with the configured provider key. Client tokens are compared as hashes and never stored.
- **Masked before stored.** Every body is masked (configured keys and client tokens first, then pattern rules) before it is recorded.
- **Recording without the text.** `trajectory.store_bodies: none` stores tokens, cost, timing and tool names but no prompt, reply, tool argument or tool result, in SQLite or in the JSONL files. Memory then cannot learn from conversations. It applies to new requests only: what was recorded before stays. Memories you save, the blocks injected from them, error messages and the Commons App's own chat history are still stored.
- **Dashboard access.** A one-time link is swapped for a session cookie; the Host header is pinned. The link's token is in `<data_dir>/dashboard.token`, readable only by your user: anyone who can read that file can open the dashboard.
- **Tool server.** `/tools` always requires a client token, whatever `require_token` says.
- **Bounded spending.** A daily hard cap refuses new requests (403 `spend_cap`); dashboard actions that call a model have their own daily cap and ask first.
- **Masked on the way out.** With `outbound.mask_secrets` (on by default) secrets in a request, tool results included, are replaced by a marker before a provider receives them and put back in the answer: keys, tokens, JWTs, `Authorization` and `Cookie` headers, PEM blocks, passwords in URLs. Commons's own prompts (reflection, judge, classifier, embedding input) are masked in full.
- **Personal data is counted, not changed.** With `outbound.pii_detect` (on by default) a detect-only sensor counts Israeli ID numbers (check digit plus a keyword), Israeli phone numbers, emails, card numbers (Luhn) and IBANs in new outbound text. Only kinds and counts are stored, never a value or a position. Bodies above `outbound.pii_max_scan_chars` are not scanned.
- **Files on disk.** `scripts/data-acl.ps1` (Windows) lists who can read the data folder, the backup folder, `.env`, `commons.yaml` and the dashboard token, removes broad groups with `-Apply`, and reports BitLocker status without changing it.
- **Untrusted text.** Web tool results are withheld from reflection, so fetched pages never become memories.

## Known gaps

- Personal data is detected but not masked; names are not detected at all.
- Detection is by pattern. A password with no digit, a short token with no known shape, or a secret with no name beside it can still reach the provider. Signed thinking blocks, images, tool definitions and server-side tools are not scanned.
- The SQLite file, JSONL files and backups are not encrypted by Commons; use disk encryption (BitLocker, FileVault, LUKS).
- A bare nine-digit ID without a keyword is not counted, on purpose: fewer false positives, lower recall.

## Out of scope

Commons is not built to be exposed on a network or shared between users. Running it behind a reverse proxy, on `0.0.0.0` or for several people is unsupported.

## Checks on this repository

CI runs the tests on Linux and Windows, CodeQL scans the code weekly and on every push, Dependabot opens update pull requests, and `npm audit` reports no known vulnerability in the dependencies. GitHub secret scanning with push protection is on.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's **Report a vulnerability** (Security → Advisories) on this repository, with the version (`package.json`), the steps to reproduce and what you expected.
