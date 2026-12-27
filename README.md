# mcp-basic-memory

Use [Basic Memory](https://github.com/basicmachines-co/basic-memory) from your MCP client without installing or updating it globally. Keep your existing projects and use the same connection to inspect frontmatter, check indexing, and run native Basic Memory commands.

- **Quick starts and background updates.** `npx` checks for the latest adapter when it starts. The Basic Memory server starts from the uv cache when available and tries an online launch if offline discovery fails. After the first successful tool call handled by a server started offline, a background check prepares newer releases for a later start. Instances using the same uv cache share a 24-hour limit on background checks. The running server keeps its version. `bm_native_cli` and the adapter's fallback `bm_status` resolve Basic Memory on each call.
- **Application files in caches.** npm and uv keep the adapter, Basic Memory, and their dependencies in their own disposable caches. Basic Memory continues to use its existing project folders, indexes, configuration, and credentials. Downloaded embedding models use the system's user cache by default. To choose their location, set `semantic_embedding_cache_dir` in Basic Memory or `FASTEMBED_CACHE_PATH`. The Basic Memory setting takes precedence.

## Connect an MCP client

Requires Node.js 22 or newer. On Windows x64 with Node.js x64 22.18 or newer, the adapter prefers `uv.exe` on your trusted `PATH`. If `uvx.exe` is missing, it uses `uv tool run`. If neither is available, it downloads and manages the latest stable uv release. Other setups require `uvx` on `PATH`. The first run may take a few minutes while dependencies download.

```sh
npx -y --prefer-online mcp-basic-memory@latest
npx -y --prefer-online mcp-basic-memory@latest --version
```

Add this entry to Codex `config.toml`. Once connected, the tool list includes `bm_fields`.

```toml
[mcp_servers.basic_memory]
command = "npx"
args = ["-y", "--prefer-online", "mcp-basic-memory@latest"]
startup_timeout_sec = 180
```

> [!TIP]
> To reduce duplicate and orphaned MCP processes and avoid filling the AI model’s context with unused tool definitions in applications such as Codex and Claude Code, we recommend using [MCP Hub Launcher](https://github.com/kucharskill/MCPHubLauncher) on Windows x64.
>
> It combines lightweight, on-demand tool discovery with [MCPHub](https://github.com/samanhappy/mcphub) for centralized server management, shared connections, on-demand startup, and automatic shutdown of idle stdio servers.

## Added tools

| Tool | What it does | Example |
| --- | --- | --- |
| `bm_fields` | Lists YAML frontmatter fields and observed values in the current files of an indexed local project or folder. Counts each value once per file and summarizes frontmatter and file issues. | `bm_fields(project="main", path="/", output_format="json")` |
| `bm_status` | Checks whether a project's index is ready without waiting. The adapter adds this tool when Basic Memory does not already provide it. | `bm_status(project="main")` |
| `bm_native_cli` | Runs a native Basic Memory command with its usual permissions and effects. Pass one argument per array element and an optional `cwd`. Returns stdout, stderr, and the exit code. Omit `args` for help. | `bm_native_cli(args=["status", "--help"])` |

Use `fields`, `value_limit`, and `value_page` to narrow or page through the `bm_fields` inventory. Issue summaries include up to two example paths per issue. Pass `issue_code` to list all affected paths for that issue. Recent file edits can appear in the inventory before the search index refreshes.

JSON results from `bm_find` and `bm_search` can include warnings about duplicate entries or incomplete indexing.
