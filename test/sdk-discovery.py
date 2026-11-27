# /// script
# requires-python = ">=3.11"
# dependencies = ["mcp==2.3.0", "fastmcp==4.1.3"]
# ///
"""Exercise two real MCP SDK clients against independent proxy processes."""

import asyncio
import json
import shutil
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from mcp.client.session import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client

SCRIPT = Path(__file__).resolve()
PROJECT = SCRIPT.parents[1]
LAUNCHER = """
  import { resolve } from 'node:path';
  import { pathToFileURL } from 'node:url';
  const [pkg, directory, python, script, starts] = process.argv.slice(1);
  const { StdioProxy } = await import(pathToFileURL(resolve(pkg, 'proxy.js')));
  const { DiscoveryCache } = await import(pathToFileURL(resolve(pkg, 'discovery-cache.js')));
  const launch = { command: python, args: [script, '--fixture', starts], env: process.env };
  const proxy = new StdioProxy({ ...launch, cache: new DiscoveryCache(launch, { directory }) });
  proxy.connect(process.stdin, process.stdout);
"""


def run_fixture(starts: Path) -> None:
    from fastmcp import FastMCP

    with starts.open("a", encoding="utf-8") as log:
        log.write("start\n")
    server = FastMCP("Discovery fixture")

    @server.tool(annotations={"readOnlyHint": True}, meta={"example": True})
    def fixture_tool() -> str:
        """Return a synthetic result."""
        return "fixture"

    server.run(show_banner=False)


async def verify(package: Path, scratch: Path) -> None:
    starts = scratch / "starts.txt"
    cache = scratch / "cache"
    node = shutil.which("node")
    assert node, "Node.js must be on PATH"
    results = []
    for index in range(2):
        cwd = scratch / str(index)
        cwd.mkdir()
        params = StdioServerParameters(
            command=node,
            args=["--input-type=module", "-e", LAUNCHER, str(package), str(cache),
                  sys.executable, str(SCRIPT), str(starts)],
            env={"FASTMCP_CHECK_FOR_UPDATES": "off", "DO_NOT_TRACK": "1"},
            cwd=str(cwd),
        )
        async with stdio_client(params) as (reader, writer):
            async with ClientSession(reader, writer, read_timeout_seconds=20) as client:
                discover = await client.discover()
                catalog = await client.list_tools()
                assert client.protocol_version == "2026-07-28"
                assert discover.ttl_ms == catalog.ttl_ms == 0
                assert discover.cache_scope == catalog.cache_scope == "private"
                assert catalog.tools[0].annotations.read_only_hint is True
                results.append([model.model_dump(by_alias=True) for model in (discover, catalog)])
                assert len(starts.read_text(encoding="utf-8").splitlines()) == 1
                if index == 1:
                    assert results[0] == results[1]
                    call = await client.call_tool("fixture_tool", {})
                    assert not call.is_error and "fixture" in call.model_dump_json()
                    assert len(starts.read_text(encoding="utf-8").splitlines()) == 2
    entries = json.loads(next(cache.glob("*.json")).read_text(encoding="utf-8"))["entries"]
    assert len(entries) == 2
    assert all(entry["expiresAt"] - entry["createdAt"] == 600_000 for entry in entries.values())
    print("MCP SDK: identical discovery with ttlMs=0, warm backend stayed stopped, fixture tool worked")


if __name__ == "__main__":
    if sys.argv[1:2] == ["--fixture"]:
        run_fixture(Path(sys.argv[2]))
    else:
        package = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else PROJECT
        scratch_dir = PROJECT / ".tmp"
        scratch_dir.mkdir(exist_ok=True)
        with TemporaryDirectory(prefix="mcp-sdk-", dir=scratch_dir) as directory:
            asyncio.run(verify(package, Path(directory)))
