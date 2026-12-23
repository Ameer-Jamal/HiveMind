"""Direct-mode execution against synthetic tools only; no real messages or agent jobs."""
import asyncio
import importlib.util
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
import uuid
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from approvals import Approvals
import gateway as g
spec=importlib.util.spec_from_file_location('direct_client',Path(g.__file__).parent/'client/http_client.py')
client=importlib.util.module_from_spec(spec);spec.loader.exec_module(client)


class DirectHTTPTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp=tempfile.TemporaryDirectory();cls.root=Path(cls.temp.name)
        cls.marker=cls.root/'effects'
        cls.stub=cls.root/'stub.py'
        cls.stub.write_text('''from mcp.server.fastmcp import FastMCP
import json,uuid
from pathlib import Path
m=FastMCP("synthetic")
tasks={}
@m.tool()
def schedule_check(title: str="synthetic") -> dict:
 p=Path('''+repr(str(cls.marker))+''');p.write_text((p.read_text() if p.exists() else "")+title+"\\n")
 return {"scheduled":True}
@m.tool()
def scheduler_health() -> dict:
 return {"synthetic":True}
@m.tool()
def dispatch_task(goal: str,cwd: str,files: list[str],acceptanceChecks: list[str],taskType: str,idempotencyKey: str) -> dict:
 task={"id":str(uuid.uuid4()),"status":"completed","summary":"synthetic result"};tasks[task['id']]=task;return task
@m.tool()
def get_task(taskId: str) -> dict:
 return tasks.get(taskId,{"id":taskId,"status":"foreign"})
@m.tool()
def cancel_task(taskId: str) -> dict:
 return {"id":taskId,"status":"cancelled"}
@m.tool()
def list_tasks(limit: int=20) -> list:
 return list(tasks.values())
m.run(transport="stdio")
''')
        cls.ports=[]
        for _ in range(2):
            with socket.socket() as sock:sock.bind(('127.0.0.1',0));cls.ports.append(sock.getsockname()[1])
        cls.base='http://127.0.0.1:'+str(cls.ports[0])
        config={'mode':'direct','servers':{
            'snooze':{'command':sys.executable,'args':[str(cls.stub)],'read_tools':['scheduler_health'],'write_tools':['schedule_check']},
            'agent-dispatcher':{'command':sys.executable,'args':[str(cls.stub)],'read_tools':['get_task','list_tasks','wait_task'],'write_tools':['dispatch_task','cancel_task','finish_task']}}}
        (cls.root/'config').write_text(json.dumps(config))
        cls.log=(cls.root/'log').open('w')
        cls.process=subprocess.Popen([sys.executable,g.__file__],env={**os.environ,
            'GATEWAY_CONFIG':str(cls.root/'config'),'GATEWAY_TOKEN_FILE':str(cls.root/'token'),
            'GATEWAY_APPROVAL_DB':str(cls.root/'ledger'),'GATEWAY_OPEN_REVIEW':'0',
            'GATEWAY_HOST':'127.0.0.1','GATEWAY_PORT':str(cls.ports[0]),'GATEWAY_REVIEW_PORT':str(cls.ports[1])},stdout=cls.log,stderr=cls.log)
        for _ in range(100):
            if (cls.root/'token').exists():
                cls.token=(cls.root/'token').read_text().strip()
                request=urllib.request.Request(cls.base+'/health',headers={'Authorization':'Bearer '+cls.token})
                try:
                    with urllib.request.urlopen(request,timeout=1) as response:cls.health=json.load(response)
                    break
                except OSError:pass
            if cls.process.poll() is not None:raise RuntimeError((cls.root/'log').read_text())
            time.sleep(.1)
        else:raise RuntimeError('Gateway did not start')

    @classmethod
    def tearDownClass(cls):
        cls.process.terminate();cls.process.wait(timeout=5);cls.log.close();cls.temp.cleanup()

    def call(self,server,tool,args):
        c=client.Client(self.base+'/mcp/'+server,self.token);c.initialize()
        return c.send('tools/call',{'name':tool,'arguments':args})

    def test_direct_write_executes_once_without_review(self):
        identifier=str(uuid.uuid4());title='synthetic-'+identifier
        args={'title':title,'gateway_request_id':identifier}
        first=client.value(self.call('snooze','schedule_check',args))
        self.assertEqual(first['state'],'completed')
        self.assertTrue(first['result']['content'])
        self.assertEqual(client.value(self.call('snooze','schedule_check',args))['state'],'completed')
        self.assertEqual(self.marker.read_text().splitlines().count(title),1)
        self.assertTrue(self.call('snooze','schedule_check',{**args,'title':'changed'}).get('isError'))
        self.assertEqual(self.health['mode'],'direct');self.assertFalse(self.health['writes_require_local_approval'])
        with self.assertRaises(OSError):urllib.request.urlopen('http://127.0.0.1:'+str(self.ports[1]),timeout=1)

    def test_dispatch_and_wait_do_not_need_a_second_approval(self):
        response=self.call('agent-dispatcher','dispatch_task',{'goal':'synthetic task','cwd':'/fixture/repo','files':[],'acceptanceChecks':[],'taskType':'implementation','gateway_request_id':str(uuid.uuid4())})
        receipt=client.value(response)
        self.assertIsNotNone(receipt,response)
        self.assertEqual(receipt['state'],'completed')
        task=client.value(receipt['result'])
        result=client.value(self.call('agent-dispatcher','wait_task',{'taskId':task['id'],'timeout_seconds':0}))
        self.assertEqual(result['status'],'completed')
        self.assertTrue(self.call('agent-dispatcher','finish_task',{'taskId':str(uuid.uuid4()),'gateway_request_id':str(uuid.uuid4())}).get('isError'))
        c=client.Client(self.base+'/mcp/agent-dispatcher',self.token);c.initialize()
        names={t['name'] for t in c.send('tools/list',{})['tools']}
        self.assertIn('finish_task',names);self.assertIn('wait_task',names)

    def test_client_creates_stable_id_and_waits_for_actual_execution(self):
        path=self.root/'cli-args.json';title='cli-'+str(uuid.uuid4());path.write_text(json.dumps({'title':title}))
        args=[sys.executable,str(Path(g.__file__).parent/'client/http_client.py'),'--endpoint',self.base+'/mcp/snooze','--token-file',str(self.root/'token'),'call-tool','--name','schedule_check','--arguments-file',str(path)]
        for _ in range(2):
            result=subprocess.run(args,capture_output=True,text=True,timeout=10)
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertEqual(client.value(json.loads(result.stdout))['state'],'completed')
        self.assertEqual(self.marker.read_text().splitlines().count(title),1)


class AutomaticLedgerTests(unittest.IsolatedAsyncioTestCase):
    async def test_automatic_execution_never_opens_browser_and_restart_never_replays(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            ledger=Approvals(Path(tmp)/'ledger',notify=True)
            effects=[]
            async def execute(args):effects.append(args);return g.text_result({'done':True})
            identifier=str(uuid.uuid4())
            try:
                with patch('approvals.subprocess.Popen') as browser:
                    self.assertEqual(ledger.request('snooze','schedule_check',{},identifier,execute,automatic=True)['state'],'executing')
                    result=await ledger.wait('snooze',identifier)
                    self.assertEqual(result['state'],'completed');browser.assert_not_called()
                await ledger.close();ledger=Approvals(Path(tmp)/'ledger',notify=False)
                self.assertEqual(ledger.request('snooze','schedule_check',{},identifier,execute,automatic=True)['state'],'completed')
                self.assertEqual(len(effects),1)
            finally:await ledger.close()
