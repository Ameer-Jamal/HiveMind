"""Exercise real stdio with disposable state. No external tasks, writes or credentials."""
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


FAKE = """
import os
from pathlib import Path
from mcp.server.fastmcp import FastMCP
server = FastMCP("example", instructions="Check the preview before saving.")
previewed = set()
@server.tool()
def preview(value: str) -> dict[str, str]:
    previewed.add(value)
    return {"value": value}
@server.tool()
def save(value: str) -> dict[str, str]:
    if value not in previewed:
        raise ValueError("Preview required")
    with Path(os.environ["LEDGER"]).open("a") as f:
        f.write(value)
    return {"saved": value}
@server.tool()
def hidden() -> str:
    return "unlisted"
server.run()
"""


async def smoke():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        runtime = Path(os.environ["HIVEMIND_HOME"])
        state = json.loads((runtime / "state.json").read_text(encoding="utf-8"))
        (root / "state.json").write_text(json.dumps({"gateway": state["gateway"]}))
        (root / "profiles").mkdir()
        ledger = root / "ledger.txt"
        fake = root / "example.py"
        fake.write_text(FAKE)
        spec = dict(command=sys.executable, args=[str(fake)], env={"LEDGER": str(ledger)})
        async with stdio_client(StdioServerParameters(**spec)) as (r, w), ClientSession(r, w) as session:
            await session.initialize()
            expected = {t.name: t for t in (await session.list_tools()).tools if t.name != "hidden"}
        servers = {"example": dict(spec, tools=list(expected)), "offline": {"command": str(root / "absent")}}
        (root / "profiles/example.json").write_text(json.dumps({"servers": servers}))
        cli = StdioServerParameters(command=sys.executable, args=[
            str(Path("bin/hivemind").resolve()), "serve", "--profile", "example"
        ], env={"HIVEMIND_HOME": tmp, "HOME": tmp})
        async with stdio_client(cli) as (r, w), ClientSession(r, w) as session:
            info = await session.initialize()
            assert "Check the preview" in info.instructions
            tools = {t.name: t for t in (await session.list_tools()).tools}
            assert set(tools) == {*expected, "search_tools", "call_tool"}
            assert all(tools[k] == v for k, v in expected.items())
            args = {"value": "once"}
            assert (await session.call_tool("hidden", {})).isError
            assert (await session.call_tool("save", args)).isError
            assert (await session.call_tool("preview", args)).structuredContent == args
            assert (await session.call_tool("call_tool", {
                "server": "example", "tool": "save", "arguments": args})).isError
            assert not ledger.exists()
            result = await session.call_tool("save", args)
            assert result.structuredContent == {"saved": "once"}, result
            assert ledger.read_text() == "once"
            print("Verified schemas, session state, isolation, denied calls and a single synthetic write")


asyncio.run(asyncio.wait_for(smoke(), 45))
