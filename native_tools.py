"""Local stdio only. Native tools keep separate identities for client approvals."""
import asyncio
import os
from pathlib import Path
import sys

from mcp import ClientSession, StdioServerParameters, types
from mcp.client.stdio import stdio_client


class NativeBackend:
    def __init__(self, name, spec):
        self.name = name
        if not Path(spec["command"]).is_absolute():
            raise ValueError(f"{name} requires an absolute executable path")
        env = dict(spec.get("env", {}))
        if name == "agent-dispatcher" and "AGENT_DISPATCHER_CLAUDE_SESSION" in os.environ:
            env["AGENT_DISPATCHER_CLAUDE_SESSION"] = os.environ["AGENT_DISPATCHER_CLAUDE_SESSION"]
        self.params = StdioServerParameters(
            command=spec["command"], args=spec.get("args", []), env=env, cwd=spec.get("cwd")
        )
        self.expected = spec.get("tools")
        if self.expected is not None and (not isinstance(self.expected, list) or
                                          not all(isinstance(t, str) for t in self.expected)):
            raise ValueError("tools must be a list of names")
        self.tools = []
        self.instructions = ""
        self.ready = asyncio.Event()
        self.stop = asyncio.Event()
        self.session = self.task = None

    async def start(self):
        self.task = asyncio.create_task(self.run())
        await self.ready.wait()

    async def run(self):
        # Enter and exit the SDK's task groups in the same task.
        try:
            async with stdio_client(self.params) as (r, w), ClientSession(r, w) as session:
                async with asyncio.timeout(15):
                    init = await session.initialize()
                    page = await session.list_tools()
                    tools = list(page.tools)
                    while page.nextCursor:
                        page = await session.list_tools(cursor=page.nextCursor)
                        tools.extend(page.tools)
                    if self.expected is not None:
                        tools = [t for t in tools if t.name in self.expected]
                        if set(self.expected) != {t.name for t in tools}:
                            raise ValueError("Missing expected tools")
                    self.tools = tools
                    self.instructions = init.instructions or ""
                    self.session = session
                    self.ready.set()
                await self.stop.wait()
        except Exception as exc:
            print(f"HiveMind backend {self.name} unavailable ({type(exc).__name__})", file=sys.stderr)
        finally:
            self.session = None
            self.ready.set()

    async def close(self):
        self.stop.set()
        if self.task:
            await self.task


def attach(server, native, gateway):
    routes = {}
    reserved = {t.name for t in gateway.discovery_tools()}
    instructions = ["Use native tools by their own names. search_tools and call_tool only access "
                    "read-only discovery. Never retry a write with an uncertain outcome."]
    for backend in native:
        if not backend.session:
            instructions.append(f"{backend.name} failed to start. Reconnect to restore its tools.")
            continue
        if backend.instructions:
            instructions.append(f"{backend.name}\n{backend.instructions}")
        for tool in backend.tools:
            if tool.name in reserved or tool.name in routes:
                raise ValueError(f"Ambiguous tool name {tool.name}")
            routes[tool.name] = (backend, tool)
    server.instructions = "\n\n".join(instructions)

    @server.list_tools()
    async def list_tools():
        return [*gateway.discovery_tools(), *(tool for _, tool in routes.values())]

    # Retain the gateway's exact handlers for discovery. Native requests go to
    # their original MCP, including metadata, without a generic write endpoint.
    original = server.request_handlers[types.CallToolRequest]

    async def forward(request):
        name = request.params.name
        if name in reserved:
            return await original(request)
        if name not in routes:
            return types.ServerResult(gateway.text_result("Unknown tool", True))
        backend, _ = routes[name]
        if backend.session is None:
            return types.ServerResult(gateway.text_result("Backend offline. Reconnect HiveMind.", True))
        try:
            outgoing = types.ClientRequest(types.CallToolRequest(params=request.params))
            result = await backend.session.send_request(outgoing, types.CallToolResult)
        except Exception:
            result = gateway.text_result("Backend call interrupted. Outcome unknown. Check before retrying.", True)
        return types.ServerResult(result)

    server.request_handlers[types.CallToolRequest] = forward
