"""Use an isolated registry and a synthetic third-party server."""
import asyncio
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def smoke():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "bin").mkdir()
        shutil.copy("bin/hivemind", root / "bin")
        shutil.copy("stdio_server.py", root)
        (root / "fake.py").write_text(encoding="utf-8", data="""
from mcp.server.fastmcp import FastMCP
app = FastMCP("example")
@app.tool()
def lookup(number: int) -> int:
    return number + 1
@app.tool()
def unlisted() -> str:
    raise RuntimeError("must not run")
app.run()
""")
        runtime = Path(os.environ["HIVEMIND_HOME"])
        gateway = json.loads((runtime / "state.json").read_text(encoding="utf-8"))["gateway"]
        (root / "components.json").write_text(json.dumps({
            "gateway": {"enabled": True},
            "example": {"enabled": True, "local_read_tools": ["lookup"]},
        }))
        (root / "components.lock.json").write_text("{}")
        (root / "state.json").write_text(json.dumps({
            "gateway": gateway,
            "example": {"current": {"path": tmp, "run": [sys.executable, str(root / "fake.py")], "args": []}},
        }))
        env = dict(HOME=tmp, PATH=os.environ["PATH"], HIVEMIND_HOME=tmp)
        cli = [sys.executable, str(root / "bin/hivemind")] if os.name == "nt" else [str(root / "bin/hivemind")]
        params = StdioServerParameters(command=cli[0], args=[*cli[1:], "serve"], env=env)
        async with stdio_client(params) as (r, w), ClientSession(r, w) as session:
            await session.initialize()
            search = await session.call_tool("search_tools", {})
            assert [t["tool"] for t in json.loads(search.content[0].text)["tools"]] == ["lookup"], search
            result = await session.call_tool("call_tool", {
                "server": "local-example", "tool": "lookup", "arguments": {"number": 41}})
            assert not result.isError and result.content[0].text == "42", result
            blocked = await session.call_tool("call_tool", {"server": "local-example", "tool": "unlisted"})
            assert blocked.isError
            print("Local extension discovery, invocation and allowlist verified")


asyncio.run(asyncio.wait_for(smoke(), 45))
