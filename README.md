# mcp-basic-memory

Use [Basic Memory](https://github.com/basicmachines-co/basic-memory) from your MCP client without installing or updating it globally. Keep your existing projects and use the same connection to inspect frontmatter, check indexing, and run native Basic Memory commands.

- **Updates on launch.** `npx` looks up the latest adapter when it starts, and `uvx basic-memory@latest mcp` resolves Basic Memory at backend startup. The running backend keeps its version until relaunched. `bm_native_cli` and the adapter's fallback `bm_status` launch Basic Memory through `uvx` on each call, so they can pick up a new release between calls in the same client session.
- **Application files in caches.** npm and uv keep the adapter, Basic Memory, and their dependencies in their own disposable caches. Basic Memory continues to use its existing project folders, indexes, configuration, and credentials. Downloaded embedding models use the system's user cache by default. To choose their location, set `semantic_embedding_cache_dir` in Basic Memory or `FASTEMBED_CACHE_PATH`. The Basic Memory setting takes precedence.

## Connect an MCP client

Requires Node.js 22+ and `uvx` on `PATH`.

```sh
npx -y --prefer-online mcp-basic-memory@latest
npx -y --prefer-online mcp-basic-memory@latest --version
```

Add this entry to Codex `config.toml`.

```toml
[mcp_servers.basic_memory]
command = "npx"
args = ["-y", "--prefer-online", "mcp-basic-memory@latest"]
startup_timeout_sec = 180
```

> [!TIP]
> To limit the impact of duplicate and orphaned MCP processes in applications such as Codex, Claude Code, etc., we recommend running this server through [mcpLazyProxy](https://github.com/kucharskill/mcpLazyProxy).

## Added tools

| Tool | What it does | Example |
| --- | --- | --- |
| `bm_fields` | Lists YAML frontmatter fields and observed values in the current files of an indexed local project or folder. Counts each value once per file and summarizes frontmatter and file issues. | `bm_fields(project="main", path="/", output_format="json")` |
| `bm_status` | Checks whether a project's index is ready without waiting. The adapter adds this tool when Basic Memory does not already provide it. | `bm_status(project="main")` |
| `bm_native_cli` | Runs a native Basic Memory command with its usual permissions and effects. Pass one argument per array element and an optional `cwd`. Returns stdout, stderr, and the exit code. Omit `args` for help. | `bm_native_cli(args=["status", "--help"])` |

Use `fields`, `value_limit`, and `value_page` to narrow or page through the `bm_fields` inventory. Issue summaries include up to two example paths per issue. Pass `issue_code` to list all affected paths for that issue. Recent file edits can appear in the inventory before the search index refreshes.

JSON results from `bm_find` and `bm_search` can include warnings about duplicate entries or incomplete indexing.
