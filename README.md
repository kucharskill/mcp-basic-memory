# mcp-basic-memory

This stdio launcher starts [Basic Memory](https://github.com/basicmachines-co/basic-memory) with `uvx basic-memory@latest mcp`. It adds a frontmatter inventory tool and requires Node.js 22+ and `uvx` on `PATH`.

```sh
npx -y --prefer-online mcp-basic-memory@latest
npx -y --prefer-online mcp-basic-memory@latest --version
```

A Codex `config.toml` entry:

```toml
[mcp_servers.basic_memory]
command = "npx"
args = ["-y", "--prefer-online", "mcp-basic-memory@latest"]
startup_timeout_sec = 180
```

To limit the impact of duplicate and orphaned MCP processes reported in Codex and Claude Code, we recommend running this and other local stdio MCP servers through [mcpLazyProxy](https://github.com/kucharskill/mcpLazyProxy).

Use `bm_fields(project="main", path="/", output_format="json")` to inventory YAML frontmatter fields and values across indexed Markdown files in a local project. Each value is counted once per file. Use `fields` to select fields and `value_limit` and `value_page` to page through values. The tool groups issues by reason and shows up to two example paths per issue. Pass `issue_code` to list all paths for a particular issue. Recent edits can appear in the inventory before the search index refreshes.

The launcher uses your existing Basic Memory projects, settings, and credentials. To choose where embedding models are downloaded, set `semantic_embedding_cache_dir` in Basic Memory or set `FASTEMBED_CACHE_PATH`. The Basic Memory setting takes precedence when both are set. Downloads, remote embedding providers, and cloud access follow your Basic Memory settings.
