# mcp-basic-memory

This stdio proxy starts [Basic Memory](https://github.com/basicmachines-co/basic-memory) on demand with `uvx basic-memory@latest mcp`. It requires Node.js 22+ and `uvx` on `PATH`.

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

The proxy forwards Basic Memory's MCP messages. It keeps the client connection open when the upstream exits and repeats the legacy MCP handshake when needed. Requests forwarded upstream set the idle timeout to one minute for initialization and tool discovery, or thirty minutes for other requests. Outstanding requests keep the upstream running.

Proxy instances share eligible discovery responses in `basic-memory/discovery` under the OS temporary directory. On a cache hit, initialization and discovery can complete without starting Basic Memory. The proxy's cache lifetime defaults to 10 minutes from the last successful write, including when the upstream returns `ttlMs: 0`. Set `MCP_BASIC_MEMORY_DISCOVERY_TTL_MS` to change the local lifetime or set it to `0` to disable caching. Cached results retain the upstream's fields and values, including its cache hints. A cache hit or a legacy MCP `ping` leaves the idle deadline unchanged.

Cache entries are keyed by the upstream command, arguments and environment. Proxy instances in different working directories can share entries when those inputs and the discovery request match. The key excludes `CODEX_TOOL_CALL_ID`, plus `PATH` and every name starting with `INIT_` or `NPM_` regardless of case. Set `MCP_BASIC_MEMORY_CACHE_IGNORE_ENV` to a comma-separated list of additional variable names to exclude from the key. The upstream receives the full launch environment. The cache stores only discovery metadata and tool schemas.

To compare the environments supplied by the MCP client, create an empty `capture-env` file in the `basic-memory/discovery` temporary directory. Each new proxy appends one JSON record with its PID, start time and original environment to `env-startup.jsonl`. This file can contain credentials. Keep it local and remove the marker to end capture.

At shutdown, the proxy closes upstream stdin and gives Basic Memory up to one minute to finish cleanup. If the launcher remains running, the proxy terminates its process tree. The same shutdown applies when the client disconnects.

Basic Memory owns project paths, configuration, indexes, model selection and credentials. Existing `BASIC_MEMORY_*` settings are inherited. The proxy supplies a default `FASTEMBED_CACHE_PATH` only when that variable is unset. Basic Memory's explicit `semantic_embedding_cache_dir` takes precedence. The fallback directory is `basic-memory/fastembed` under the platform's user cache (`%LOCALAPPDATA%` on Windows, `~/Library/Caches` on macOS, and `$XDG_CACHE_HOME` or `~/.cache` on Linux). `uv` manages its own environment cache.

Basic Memory watches files while its process is running. Downloads, remote embedding providers and cloud access follow the user's Basic Memory settings. The proxy adds no hosted service or per-request fee.

Run `npm run check` for automated checks, `uv run test/sdk-discovery.py` to verify the cache with the Python MCP SDK and a FastMCP fixture, or `npm run release:prepare` to verify and pack an npm archive. GitHub Releases publish through npm Trusted Publishing.
