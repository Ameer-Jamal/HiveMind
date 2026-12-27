"""Non-mutating MCP checks, run by the candidate gateway interpreter."""
import asyncio
import json
import sys

from autoconfigure import inspect_server


async def check(request):
    if request.get("combined"):
        actual = await inspect_server(request["combined"], combined=True)
        if not set(request.get("tools", [])) <= actual.keys():
            raise ValueError("Combined profile lost registered tools")
        return
    after = await inspect_server(request["after"])
    if request.get("before"):
        before = await inspect_server(request["before"])
        for name in request.get("tools") or before:
            for key in ("inputSchema", "outputSchema", "annotations"):
                if before[name].get(key) != after[name].get(key):
                    raise ValueError(f"Incompatible tool: {name} ({key})")
    if not set(request.get("tools", [])) <= after.keys():
        raise ValueError("Missing registered tools")


if __name__ == "__main__":
    asyncio.run(check(json.load(sys.stdin)))
