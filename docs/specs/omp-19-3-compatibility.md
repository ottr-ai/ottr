# omp 19.3.0 compatibility

## Behavior

Ottr keeps the omp 19.1.1 image pin. A later bump card owns the version change.

Ottr reads both plaintext and encrypted omp credential rows. It preserves the store and its encryption setting.
The `salt` column marks an encrypted row. Older stores have no such column.
Ottr uses the OS vault entry that omp defines to decrypt those rows in memory.
It uses omp's published HKDF-SHA256 and AES-256-GCM format. It does not create or change the master key.
Credential reads become asynchronous because the OS vault API is asynchronous. Every caller awaits the result.
Login order still uses OAuth `authorizedAt`, not refresh time. Token loans still exclude API keys and refresh tokens.

A missing key or a failed authentication tag produces an error. Ottr never treats an encrypted row as plaintext.
Errors contain no keys, tokens, credential payloads, or ciphertext.
Plaintext stores do not require vault access. Tests supply a key reader and never access the real OS vault.
The probe store contains only redacted credential values. Decryption occurs before redaction.
No real master key, salt, ciphertext, or credential value enters the candidate VM.

VM model overrides use the per-turn token for gateway authorization.
They remove provider Authorization headers without regard to capitalization. Other provider settings remain unchanged.

## Assumptions and boundaries

The published omp 19.3.0 source defines the credential format and the vault entry.
The vault belongs to the account that runs the board. A container cannot use a host account's vault.
For an encrypted host store, the stack needs a new, empty credential snapshot and its own sign-ins.
Installation docs state this limit.
The implementation does not disable encryption or transfer a master key.

## Acceptance checks

- Plaintext stores with no salt column retain their existing behavior on omp 19.1.1.
- Real SQLite fixtures contain encrypted OAuth and API-key rows with valid and invalid keys.
- A refreshed OAuth row does not replace a later API-key login in the board's choice.
- Token loans use decrypted access tokens and preserve the existing expiry and refresh checks.
- An unavailable key and altered ciphertext fail without secret values in errors.
- The probe decrypts before redaction and sends no source credential values to the VM.
- VM overrides remove every Authorization header casing and preserve unrelated headers.
- Fixed-seed properties cover encrypted credential round trips and header casing.
- Run `bun run check` and `bun test --timeout=20000` after the final edit.

## Non-goals

No image pin change, dependency addition, prompt wording change, credential rewrite, key export, or automatic provider migration.
Configuration migration remains an interactive omp action. Ottr's print-mode runs do not invoke it.
Kimi and Moonshot environment keys retain the meanings that each omp version defines.
Removed provider IDs and custom cache settings remain user configuration, not Ottr aliases.

## Release review evidence

The review used the published npm source archives for version 19.3.0.
The local archive roots were `/tmp/omp193-1357/package` and `/tmp/omp193-1357/<dependency>/package`.
The installed comparison version was omp 19.1.1.
No candidate code ran on the board host.

1. **Configuration discovery: no code change.** The migration offer runs inside `runInteractiveMode` in coding-agent `src/main.ts:757,839,928`.
   Ottr uses print mode and JSON output in `src/runner.ts`, `buildOmpArgs`.
   The overlays retain supported keys in coding-agent `src/extensibility/settings.ts`, `src/mcp/settings.ts`, and `src/exec/settings.ts`.
   Ottr already disables project skill discovery in `src/pluginSkills.ts` and project MCP discovery in `extension/no-discovery.yml`.
   The release stops foreign user configuration imports. Users who need that configuration must migrate it into their omp user layer.
2. **Encrypted credentials: code and installation docs change.** pi-ai `src/auth/sqlite-credential-store.ts:691-714` selects encryption mode.
   Its `src/auth/credential-cipher.ts:29-35,57-85` defines the vault entry and cipher format.
   Ottr previously parsed `auth_credentials.data` directly in `src/login.ts`, `src/tokens.ts`, and `src/ompProbeTransport.ts`.
   Ciphertext is not JSON. Ottr now decrypts before login selection, token loans, and probe redaction.
   Metadata-only disabled-state reads and writes need no format change.
3. **Gateway: authorization override changes.** pi-ai `src/providers/pi-native-client.ts:124-132` gives a custom Authorization header precedence over the API key.
   Ottr's `src/vmGuest.ts`, `writeProviderOverrides`, previously kept those headers while it changed the API key to `OTTR_VM_TOKEN`.
   The VM now removes those headers from provider and model overrides.
   The stdio ready envelope remains in pi-ai `src/auth-gateway/stdio.ts:50`.
   Ottr's `src/forkAnalysis.ts`, `runGateway`, still uses that envelope.
   `src/llmGateway.ts` still uses supported `token --json`, `serve --bind`, and health routes.
   The removed caller options do not control Ottr's proxy.
   No published catalog auth rule enables `device-bound`.
4. **Kimi and Moonshot: no code change.** Ottr does not map `KIMI_API_KEY` or `MOONSHOT_API_KEY`.
   Catalog `src/compat/rules/providers/moonshot.kdl` and `kimi-code.kdl` define the new key meanings.
   Before a later bump, users with Moonshot keys under `KIMI_API_KEY` must move them to `MOONSHOT_API_KEY`.
   The provider matrix in `docs/specs/provider-credentials.md` explicitly describes omp 18.12.3, not 19.3.0.
5. **Bash cwd: no code change.** Coding-agent `src/tools/bash.ts:566-628` removes `cwd` from its public schema.
   `grep -n cwd src/prompts.ts` returns no match.
   The `cwd` field in `extension/tracker.ts` belongs to Ottr's `sandbox_run`, not omp's bash tool.
6. **Extensions, providers, and cache: no code change.** Coding-agent `src/extensibility/extensions/types.ts` retains all tracker events and methods.
   The tracker uses `tool_result`, `before_agent_start`, `session_stop`, `registerTool`, session names, and `pi.zod`.
   It does not use the new turn-end fields, `cancelAsyncJob`, or todo backend hooks.
   Ottr reads providers from omp rather than a fixed Google list.
   It does not set `promptCache.breakpoint`.
   Catalog `src/types.ts:220-306` retains token usage fields and `cost.total`.
   The JSON event stream retains the message and tool events that `src/runner.ts` reads.
   `src/session.ts` and `src/ompStats.ts` read transcript JSON lines, not omp's stats database schema.

The original encrypted-token path failed a real SQLite fixture with `holds unreadable data`.
The same fixture uses the access token after the adaptation.
Fixture secrets and encryption keys come from `randomBytes`; no credential is stored in source.
The key stays in the OS vault because Ottr must not weaken credential protection for compatibility.
Mutation tests do not run in a work turn, as AGENTS.md requires.
