"""Synthetic Muse-to-dispatcher integration. Never launches a real agent."""
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import gateway as g
from dispatcher_scope import DispatcherScope, result_value
import test_gateway as existing


class ScopeTests(unittest.TestCase):
    def test_worker_deadline_and_preflight(self):
        scope = DispatcherScope(None)
        base = {'goal': 'fixture', 'cwd': '/fixture/repo'}
        request_id = str(uuid.uuid4())
        self.assertEqual(scope.dispatch({**base, 'deadlineSeconds': 600}, request_id)['deadlineSeconds'], 600)
        for deadline in (True, 59, 86401):
            with self.assertRaisesRegex(ValueError, 'deadlineSeconds'):
                scope.dispatch({**base, 'deadlineSeconds': deadline}, request_id)
        with self.assertRaisesRegex(ValueError, 'before queueing.*specific permission request'):
            scope.dispatch({**base, 'requiredAccess': ['interactive_approval']}, request_id)

    def test_prerequisites_pass_through_without_allowing_shell_or_host_paths(self):
        scope = DispatcherScope(None)
        base = {'goal': 'fixture', 'cwd': '/fixture/repo'}
        request_id = str(uuid.uuid4())
        prerequisites = {'requiredFiles': ['Cargo.lock', 'fixtures/input file.txt'],
                         'requiredCommands': ['cargo', 'node']}
        result = scope.dispatch({**base, **prerequisites}, request_id)
        for key, value in prerequisites.items():
            self.assertEqual(result[key], value)
        for field, value in [('requiredFiles', ['/host/cache']),
                             ('requiredFiles', ['../secret']),
                             ('requiredFiles', ['.git/config']),
                             ('requiredCommands', ['cargo test']),
                             ('requiredCommands', ['/bin/sh'])]:
            with self.assertRaisesRegex(ValueError, field):
                scope.dispatch({**base, field: value}, request_id)
        for access, action in [('live_device', 'running simulator'),
                               ('signed_in_cli', 'signed-in CLI'),
                               ('network_fetch', 'Fetch the required dependencies'),
                               ('host_file', 'Review the host file'),
                               ('host_process', 'Run the host process')]:
            with self.assertRaisesRegex(ValueError, 'before queueing.*' + action):
                scope.dispatch({**base, 'requiredAccess': [access]}, request_id)

    def test_request_identity_is_gateway_owned(self):
        scope = DispatcherScope(None)
        request_id = str(uuid.uuid4())
        args = scope.dispatch({'goal': 'fixture', 'cwd': '/fixture/repo'}, request_id)
        self.assertEqual(args['idempotencyKey'], 'muse-gateway:' + request_id)
        self.assertNotIn('origin', args)
        for extra in [{'origin': {'client': 'codex', 'sessionId': str(uuid.uuid4())}},
                      {'idempotencyKey': 'another-chat-key'}, {'command': 'arbitrary'}]:
            with self.assertRaises(ValueError):
                scope.dispatch({'goal': 'fixture', 'cwd': '/fixture/repo', **extra}, request_id)
        for bad in [{'cwd': '../repo'}, {'files': ['../secret']}, {'model': 'anything'},
                    {'prefer': 'opencode', 'model': 'openai/model'}]:
            with self.assertRaises(ValueError):
                scope.dispatch({'goal': 'fixture', 'cwd': '/fixture/repo', **bad}, request_id)

    def test_reads_and_mutations_are_separate(self):
        for tool in ['dispatch_task', 'cancel_task']:
            with self.assertRaises(ValueError):
                g.Downstream('agent-dispatcher', {'command': 'node', 'read_tools': [tool]})
        scope = DispatcherScope(None)
        for args in [{'taskId': str(uuid.uuid4())},
                     {'taskId': str(uuid.uuid4()), 'acknowledge': True}]:
            with self.assertRaises(ValueError):
                scope.task(args)
        for args in [{'limit': True}, {'limit': 101}, {'origin': 'other'}]:
            with self.assertRaises(ValueError):
                scope.listing(args)


class DispatcherHTTPTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.work = Path(cls.temp.name)
        cls.marker = cls.work / 'calls.jsonl'
        cls.foreign = str(uuid.uuid4())
        stub = '''from mcp.server.fastmcp import FastMCP
from pathlib import Path
import json,uuid
m=FastMCP("synthetic-dispatcher")
tasks={}
marker=Path(MARKER)
def record(name,args):
 with marker.open('a') as f:f.write(json.dumps({'name':name,'args':args})+'\\n')
@m.tool()
def dispatch_task(goal:str,cwd:str,idempotencyKey:str,files:list[str]=[],acceptanceChecks:list[str]=[],taskType:str='implementation',prefer:str|None=None,model:str|None=None,origin:dict|None=None)->dict:
 record('dispatch_task',locals())
 task_id=str(uuid.uuid5(uuid.NAMESPACE_URL,idempotencyKey))
 task={'id':task_id,'status':'completed','summary':'Synthetic worker result; no real agent launched'}
 tasks[task_id]=task
 return task
@m.tool()
def get_task(taskId:str,acknowledge:bool=False,origin:dict|None=None)->dict:
 record('get_task',{'taskId':taskId,'acknowledge':acknowledge})
 return tasks.get(taskId,{'id':taskId,'status':'completed','summary':'PRIVATE OTHER CHAT'})
@m.tool()
def list_tasks(limit:int=20)->list[dict]:
 record('list_tasks',{})
 return [{'id':FOREIGN,'summary':'PRIVATE OTHER CHAT'}]
@m.tool()
def cancel_task(taskId:str)->dict:
 record('cancel_task',{'taskId':taskId})
 return {'id':taskId,'status':'cancelled'}
@m.tool()
def usage_status()->dict:
 return {'workerHealthy':True,'synthetic':True}
m.run(transport='stdio')
'''.replace('MARKER', repr(str(cls.marker))).replace('FOREIGN', repr(cls.foreign))
        (cls.work / 'stub.py').write_text(stub)
        config = {'mode': 'ask-first', 'servers': {'agent-dispatcher': {
            'command': sys.executable, 'args': [str(cls.work / 'stub.py')],
            'read_tools': ['get_task', 'list_tasks', 'usage_status'],
            'write_tools': ['dispatch_task', 'cancel_task']}}}
        (cls.work / 'config.json').write_text(json.dumps(config))
        ports = []
        for _ in range(2):
            with socket.socket() as sock:
                sock.bind(('127.0.0.1', 0))
                ports.append(sock.getsockname()[1])
        port, cls.review_port = ports
        cls.endpoint = f'http://127.0.0.1:{port}'
        cls.log = (cls.work / 'log').open('w')
        cls.process = subprocess.Popen([sys.executable, str(ROOT / 'gateway.py')], env={
            **os.environ, 'GATEWAY_CONFIG': str(cls.work / 'config.json'),
            'GATEWAY_TOKEN_FILE': str(cls.work / 'token'), 'GATEWAY_HOST': '127.0.0.1',
            'GATEWAY_PORT': str(port), 'GATEWAY_REVIEW_PORT': str(cls.review_port),
            'GATEWAY_OPEN_REVIEW': '0', 'GATEWAY_APPROVAL_DB': str(cls.work / 'ledger.sqlite3')},
            stdout=cls.log, stderr=cls.log)
        for _ in range(100):
            if (cls.work / 'token').exists():
                cls.token = (cls.work / 'token').read_text().strip()
                try:
                    req = urllib.request.Request(cls.endpoint + '/health', headers={'Authorization': 'Bearer ' + cls.token})
                    with urllib.request.urlopen(req, timeout=1) as response:
                        json.load(response)
                    break
                except OSError:
                    pass
            if cls.process.poll() is not None:
                raise RuntimeError((cls.work / 'log').read_text())
            time.sleep(.1)
        else:
            cls.process.terminate()
            cls.process.wait(timeout=5)
            raise RuntimeError('Synthetic gateway did not start')

    @classmethod
    def tearDownClass(cls):
        cls.process.terminate()
        cls.process.wait(timeout=5)
        cls.log.close()
        cls.temp.cleanup()

    def client(self):
        c = existing.client_module.Client(self.endpoint + '/mcp/agent-dispatcher', self.token)
        c.initialize()
        return c

    def call(self, tool, args):
        return self.client().send('tools/call', {'name': tool, 'arguments': args})

    @staticmethod
    def value(result):
        return json.loads(result['content'][0]['text'])

    def request(self, request_id=None, goal='fixture task'):
        request_id = request_id or str(uuid.uuid4())
        result = self.call('dispatch_task', {'goal': goal, 'cwd': '/fixture/repo', 'gateway_request_id': request_id})
        self.assertFalse(result.get('isError'))
        return request_id, self.value(result)

    def status(self, request_id):
        return self.value(self.call('gateway_write_status', {'request_id': request_id}))

    def decide(self, request_id, decision):
        url = f'http://127.0.0.1:{self.review_port}/review/agent-dispatcher/{request_id}'
        with urllib.request.urlopen(url, timeout=2) as response:
            page = response.read().decode()
        csrf = re.search(r'name="csrf" value="([^"]+)"', page)[1]
        request = urllib.request.Request(url, data=urllib.parse.urlencode({'csrf': csrf, 'decision': decision}).encode())
        with urllib.request.urlopen(request, timeout=2) as response:
            self.assertEqual(response.status, 200)

    def wait_complete(self, request_id):
        for _ in range(80):
            receipt = self.status(request_id)
            if receipt['state'] not in ('pending', 'executing'):
                return receipt
            time.sleep(.05)
        self.fail('Synthetic approved action did not finish')

    def records(self, name):
        return [r for r in (json.loads(l) for l in self.marker.read_text().splitlines()) if r['name'] == name] if self.marker.exists() else []

    def test_approval_launch_result_and_retry_are_scoped(self):
        before = len(self.records('dispatch_task'))
        request_id, receipt = self.request()
        self.assertEqual(receipt['state'], 'pending')
        self.assertEqual(len(self.records('dispatch_task')), before)
        self.decide(request_id, 'approve')
        receipt = self.wait_complete(request_id)
        self.assertEqual(receipt['state'], 'completed')
        task_id = result_value(receipt['result'])['id']
        self.assertEqual(len(self.records('dispatch_task')), before + 1)
        self.assertEqual(self.request(request_id)[1]['state'], 'completed')
        self.assertEqual(len(self.records('dispatch_task')), before + 1)
        read = self.call('get_task', {'taskId': task_id})
        self.assertFalse(read.get('isError'))
        self.assertEqual(result_value(read)['summary'], 'Synthetic worker result; no real agent launched')
        listing = self.value(self.call('list_tasks', {}))
        self.assertIn(task_id, [t['id'] for t in listing])
        self.assertNotIn(self.foreign, [t['id'] for t in listing])
        self.assertEqual(self.records('list_tasks'), [])
        before = len(self.records('cancel_task'))
        cancel_id = str(uuid.uuid4())
        result = self.call('cancel_task', {'taskId': task_id, 'gateway_request_id': cancel_id})
        self.assertEqual(self.value(result)['state'], 'pending')
        self.assertEqual(len(self.records('cancel_task')), before)
        self.decide(cancel_id, 'approve')
        self.assertEqual(self.wait_complete(cancel_id)['state'], 'completed')
        self.assertEqual(len(self.records('cancel_task')), before + 1)

    def test_other_chat_ids_and_acknowledgement_are_blocked(self):
        for tool in ('get_task', 'cancel_task'):
            result = self.call(tool, {'taskId': self.foreign, 'gateway_request_id': str(uuid.uuid4())})
            self.assertTrue(result.get('isError'))
        self.assertTrue(self.call('get_task', {'taskId': self.foreign, 'acknowledge': True}).get('isError'))
        self.assertFalse(any(r['args']['taskId'] == self.foreign for r in self.records('get_task')))

    def test_schema_does_not_advertise_other_chat_origins_or_keys(self):
        tools = {t['name']: t for t in self.client().send('tools/list', {})['tools']}
        self.assertEqual(set(tools), {'dispatch_task', 'get_task', 'list_tasks', 'cancel_task', 'usage_status', 'gateway_write_status'})
        schema = tools['dispatch_task']['inputSchema']
        self.assertNotIn('origin', schema['properties'])
        self.assertNotIn('idempotencyKey', schema['properties'])
        self.assertIn('gateway_request_id', schema['required'])
        self.assertNotIn('acknowledge', tools['get_task']['inputSchema']['properties'])
        self.assertNotIn('outputSchema', tools['list_tasks'])

    def test_rejection_and_changed_payload_do_not_launch(self):
        before = len(self.records('dispatch_task'))
        request_id, _ = self.request()
        self.assertTrue(self.call('dispatch_task', {'goal': 'changed', 'cwd': '/fixture/repo', 'gateway_request_id': request_id}).get('isError'))
        self.decide(request_id, 'reject')
        self.assertEqual(self.status(request_id)['state'], 'rejected')
        self.assertEqual(len(self.records('dispatch_task')), before)

    def test_endpoint_requires_bearer_token(self):
        with self.assertRaises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(self.endpoint + '/mcp/agent-dispatcher', timeout=2)
        self.assertEqual(error.exception.code, 401)

class OwnershipPersistenceTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_successful_dispatch_receipts_grant_durable_task_access(self):
        from approvals import Approvals
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'ledger.sqlite3'
            approvals=Approvals(path,notify=False)
            owned=str(uuid.uuid4())
            async def execute(args):
                return g.text_result({'id':owned,'status':'queued'})
            request_id=str(uuid.uuid4())
            approvals.request('agent-dispatcher','dispatch_task',{},request_id,execute)
            scope=DispatcherScope(approvals)
            self.assertEqual(scope.task_ids(),[])
            approvals.decide('agent-dispatcher',request_id,'approve')
            await __import__('asyncio').gather(*approvals.tasks)
            self.assertEqual(scope.task({'taskId':owned}),{'taskId':owned})
            await approvals.close()
            reopened=Approvals(path,notify=False)
            try:
                self.assertEqual(DispatcherScope(reopened).task({'taskId':owned}),{'taskId':owned})
                with self.assertRaises(ValueError):DispatcherScope(reopened).task({'taskId':str(uuid.uuid4())})
            finally:
                await reopened.close()
