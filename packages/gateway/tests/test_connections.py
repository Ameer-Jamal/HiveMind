"""Real synthetic MCP processes: reuse, concurrency, recovery and uncertain writes."""
import asyncio
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
import unittest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from gateway import Downstream
from approvals import Approvals

class ConnectionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp=tempfile.TemporaryDirectory();self.root=Path(self.temp.name)
        self.script=self.root/'backend.py';self.marker=self.root/'effects'
        self.script.write_text('''from mcp.server.fastmcp import FastMCP
from pathlib import Path
import os
m=FastMCP('fixture')
@m.tool()
def scheduler_health() -> dict:
 return {'pid':os.getpid()}
@m.tool()
def schedule_check() -> dict:
 p=Path('''+repr(str(self.marker))+''');p.write_text((p.read_text() if p.exists() else '')+'effect\\n')
 os._exit(9)
m.run(transport='stdio')
''')
        self.ledger=Approvals(self.root/'ledger',notify=False)
        self.d=Downstream('snooze',{'command':sys.executable,'args':[str(self.script)],'read_tools':['scheduler_health'],'write_tools':['schedule_check'],'timeout_seconds':3},mode='direct',approvals=self.ledger)
        await self.d.start()

    async def asyncTearDown(self):
        await self.ledger.close();await self.d.close();self.temp.cleanup()

    async def pid(self):
        result=await self.d.call('scheduler_health',{})
        return json.loads(result.content[0].text)['pid']

    async def test_reuse_concurrent_calls_and_recover_process_death(self):
        first=await self.pid()
        self.assertEqual(await asyncio.gather(*(self.pid() for _ in range(12))),[first]*12)
        self.assertTrue(self.d.health()['up'])
        os.kill(first,signal.SIGKILL)
        # Monitor notices EOF without depending on a caller to discover failure.
        for _ in range(120):
            await asyncio.sleep(.1)
            if self.d.reconnects and self.d.health()['up']:break
        self.assertGreater(self.d.reconnects,0)
        self.assertNotEqual(await self.pid(),first)

    async def test_uncertain_write_is_not_replayed_after_recovery(self):
        import uuid
        args={'gateway_request_id':str(uuid.uuid4())}
        result=await self.d.call('schedule_check',args)
        receipt=json.loads(result.content[0].text)
        self.assertEqual(receipt['state'],'unknown')
        again=await self.d.call('schedule_check',args)
        self.assertEqual(json.loads(again.content[0].text)['state'],'unknown')
        self.assertEqual(self.marker.read_text(),'effect\n')

    async def test_unavailable_backend_recovers_without_gateway_restart(self):
        await self.d.close()
        missing=self.root/'later.py'
        self.d=Downstream('snooze',{'command':sys.executable,'args':[str(missing)],'read_tools':['scheduler_health'],'timeout_seconds':.2})
        await self.d.start()
        self.assertFalse(self.d.health()['up'])
        missing.write_text(self.script.read_text())
        # Initialization of a real Python MCP process needs more than .2 seconds.
        self.d.timeout=3
        await asyncio.wait_for(self.d.session_ready.wait(),8)
        self.assertTrue(self.d.health()['up'])
        await self.pid()
