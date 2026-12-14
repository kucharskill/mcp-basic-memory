# /// script
# requires-python = ">=3.11"
# dependencies = ["mcp==2.3.0", "fastmcp==4.1.3"]
# ///
"""Call bm_fields with the Python MCP SDK, directly and through mcpLazyProxy."""

import asyncio
import shutil
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from mcp.client.session import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client

SCRIPT = Path(__file__).resolve()
PROJECT = SCRIPT.parents[1]
LAUNCHER = """
  import { StdioProxy } from './proxy.js';
  const [python, script, root] = process.argv.slice(1);
  const proxy = new StdioProxy({ command: python, args: [script, '--fixture', root] });
  process.exitCode = await proxy.connect(process.stdin, process.stdout);
  process.stdin.destroy();
"""


def fixture(root: Path) -> None:
    from fastmcp import FastMCP

    with (root / "starts.txt").open("a", encoding="utf-8") as starts:
        starts.write("start\n")
    app = FastMCP("Basic Memory fixture")

    @app.tool()
    def bm_project_list(output_format: str) -> dict:
        assert output_format == "json"
        return {"result": {"projects": [
            {"name": "fixture", "external_id": "fixture-id", "source": "local", "local_path": str(root)}
        ]}}

    @app.tool()
    def bm_find(project: str, path: str, depth: int, page: int, page_size: int, output_format: str) -> dict:
        assert project == "fixture-id"
        return {"result": {"nodes": [{"type": "file", "file_path": "sample.md"}], "has_more": False}}

    app.run(show_banner=False)


async def verify(root: Path, outer: str | None) -> None:
    node = shutil.which("node")
    assert node
    (root / "sample.md").write_text("---\ntags: [prawo karne]\n---\n", encoding="utf-8")
    args = ["--input-type=module", "-e", LAUNCHER, sys.executable, str(SCRIPT), str(root)]
    command = node
    if outer:
        command = outer
        args = ["--cache-dir", str(root / "proxy-cache"), "--idle-ms", "30000",
                "--shutdown-ms", "2000", "--", node, *args]
    server = StdioServerParameters(command=command, args=args, cwd=str(PROJECT),
                                   env={"FASTMCP_CHECK_FOR_UPDATES": "off", "DO_NOT_TRACK": "1"})
    async with stdio_client(server) as (reader, writer):
        async with ClientSession(reader, writer, read_timeout_seconds=25) as client:
            await client.discover()
            catalog = await client.list_tools()
            assert any(tool.name == "bm_fields" for tool in catalog.tools)
            fields = {"project": "fixture", "output_format": "json"}
            result = await client.call_tool("bm_fields", fields)
            assert not result.is_error, result
            observed = result.structured_content["result"]
            assert observed["fields"] == [
                {"name": "tags", "distinct": 1, "values": [{"value": "prawo karne", "count": 1}]}
            ]
            by_id = await client.call_tool("bm_fields", {**fields, "project": "fixture-id", "path": "/"})
            assert not by_id.is_error, by_id
            assert by_id.structured_content["result"]["fields"] == observed["fields"]
            if outer:
                previous_starts = (root / "starts.txt").read_text(encoding="utf-8").splitlines()
                stopped = await client.call_tool("mcp_process_status", {"keep_alive_sec": 0})
                assert not stopped.is_error, stopped
                repeated = await client.call_tool("bm_fields", fields)
                assert repeated.structured_content["result"] == observed
                starts = (root / "starts.txt").read_text(encoding="utf-8").splitlines()
                assert len(starts) == len(previous_starts) + 1
    print("bm_fields worked " + ("after mcpLazyProxy stopped and restarted the backend" if outer else "directly"))


if __name__ == "__main__":
    if sys.argv[1:2] == ["--fixture"]:
        fixture(Path(sys.argv[2]))
    else:
        scratch = PROJECT / ".tmp"
        scratch.mkdir(exist_ok=True)
        with TemporaryDirectory(dir=scratch, prefix="sdk-fields-") as directory:
            asyncio.run(verify(Path(directory), sys.argv[1] if len(sys.argv) > 1 else None))
