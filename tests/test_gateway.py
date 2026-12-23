"""Self-contained tests: no real accounts, vault, Teams session, or scheduler state."""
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
from unittest.mock import patch
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import gateway as g
spec = importlib.util.spec_from_file_location('http_client', ROOT/'client/http_client.py')
client_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client_module)


def repo_spec(repos):
    return {'command': sys.executable, 'read_tools': list(g.SAFE_READS['repolens']),
            'allowed_repositories': repos}


class PolicyTests(unittest.TestCase):
    def test_config_matches_mode_and_verified_tools(self):
        config = json.loads((ROOT/'config.example.json').read_text())
        for name, spec in config['servers'].items():
            d = g.Downstream(name, spec,mode=config.get('mode','read-only'),approvals=object() if config.get('mode') in ('ask-first','direct') else None)
            self.assertLessEqual(d.allowed, g.SAFE_READS[name] | g.SAFE_WRITES[name])
            if config.get('mode') in ('ask-first','direct'):self.assertLessEqual(d.write_tools,g.SAFE_WRITES[name])
            else:self.assertFalse(d.write_tools)
        self.assertNotIn('--allow-write', config['servers']['agent-memory']['args'])

    def test_cannot_relabel_write_as_read(self):
        for name, tool in [('snooze', 'schedule_check'), ('relayops', 'teams_send_message'),
                           ('agent-memory', 'memory_remember'), ('repolens', 'approve_pull_request')]:
            with self.assertRaises(ValueError):
                g.Downstream(name, {'command': sys.executable, 'read_tools': [tool]})
            with self.assertRaises(ValueError):
                g.Downstream(name, {'command': sys.executable, 'write_tools': [tool]})

    def test_binding_rejects_non_tailscale_addresses(self):
        with patch.object(g, 'tailscale_addresses', return_value={'100.101.102.103'}):
            for host in ['127.0.0.1', '::1', '100.101.102.103']:
                self.assertEqual(g.validate_host(host), host)
            for host in ['0.0.0.0', '::', '', 'localhost', '192.168.1.50', '8.8.8.8', '100.101.102.104']:
                with self.assertRaises(ValueError): g.validate_host(host)

    def test_token_permissions_and_reuse(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'token'
            token=g.load_token(path)
            self.assertEqual(g.load_token(path),token)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            link=Path(tmp)/'link';link.symlink_to(path)
            with self.assertRaises(ValueError):g.load_token(link)

    def test_memory_excerpt_scope(self):
        d=g.Downstream('agent-memory',{'command':'node','read_tools':['memory_search','memory_read']})
        for path in ['MEMORY.md','INDEX.md','/etc/passwd','topics/../INDEX.md']:
            with self.assertRaises(ValueError):d.prepare('memory_read',{'path':path})
        with self.assertRaises(ValueError):d.prepare('memory_search',{'query':'a','source':'notes'})
        self.assertEqual(d.prepare('memory_read',{'path':'topics/test.md','lines':100})['lines'],60)

    def test_repository_scope_and_no_checkout(self):
        repo={'provider':'github','owner':'example','slug':'allowed'}
        d=g.Downstream('repolens',repo_spec([repo]))
        for args in [{'workspace':'other','slug':'allowed'}, {'slug':'other'},
                     {'scope':'all'}, {'repo_dir':'/tmp/other'},
                     {'reference':'https://github.com/other/repo/pull/1'}]:
            with self.assertRaises(ValueError):d.prepare('get_pr_diff',args)
        args=d.prepare('get_pr_diff',{'pr_id':'1','ensure_checkout':True})
        self.assertFalse(args['ensure_checkout'])
        self.assertEqual(args['workspace'],'example')
        with self.assertRaises(ValueError):
            d.prepare('get_file_content_at_ref',{'file_path':'../secret','ref':'main'})
        empty=g.Downstream('repolens',repo_spec([]))
        with self.assertRaises(ValueError):empty.prepare('get_pr_diff',{'pr_id':'1'})

    def test_probe_deadline(self):
        with tempfile.TemporaryDirectory() as tmp:
            script=Path(tmp)/'hung.py';script.write_text('import time; time.sleep(60)')
            d=g.Downstream('snooze',{'command':sys.executable,'args':[str(script)],
                          'read_tools':['scheduler_health'],'timeout_seconds':.15})
            started=time.monotonic();g.anyio.run(d.probe)
            self.assertIsNotNone(d.error)
            self.assertLess(time.monotonic()-started,5)


class HTTPTests(unittest.TestCase):
    askfirst=False
    @classmethod
    def setUpClass(cls):
        cls.temp=tempfile.TemporaryDirectory();cls.work=Path(cls.temp.name)
        cls.marker=cls.work/'write-marker'
        (cls.work/'stub.py').write_text('''from mcp.server.fastmcp import FastMCP
from pathlib import Path
m=FastMCP("synthetic")
@m.tool()
def scheduler_health() -> dict[str, bool]:
 return {"synthetic": True}
@m.tool()
def schedule_check() -> str:
 Path('''+repr(str(cls.marker))+''').write_text("UNEXPECTED WRITE")
 return "wrote"
m.run(transport="stdio")
''')
        config={'servers':{'snooze':{'command':sys.executable,'args':[str(cls.work/'stub.py')],
                        'read_tools':['scheduler_health'], 'write_tools':['schedule_check'] if cls.askfirst else []},'repolens':repo_spec([])}}
        if cls.askfirst:config['mode']='ask-first'
        with socket.socket() as sock:
            sock.bind(('127.0.0.1',0));cls.review_port=sock.getsockname()[1]
        (cls.work/'config.json').write_text(json.dumps(config))
        with socket.socket() as sock:
            sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
        cls.endpoint=f'http://127.0.0.1:{port}'
        cls.log=(cls.work/'log').open('w')
        cls.process=subprocess.Popen([sys.executable,str(ROOT/'gateway.py')],env={**os.environ,
            'GATEWAY_CONFIG':str(cls.work/'config.json'),'GATEWAY_TOKEN_FILE':str(cls.work/'token'),
            'GATEWAY_HOST':'127.0.0.1','GATEWAY_PORT':str(port),'GATEWAY_REVIEW_PORT':str(cls.review_port),'GATEWAY_OPEN_REVIEW':'0','GATEWAY_APPROVAL_DB':str(cls.work/'approvals.sqlite3')},stdout=cls.log,stderr=cls.log)
        for _ in range(100):
            if (cls.work/'token').exists():
                cls.token=(cls.work/'token').read_text().strip()
                try:
                    req=urllib.request.Request(cls.endpoint+'/health',headers={'Authorization':'Bearer '+cls.token})
                    with urllib.request.urlopen(req,timeout=1) as response:cls.health=json.load(response)
                    break
                except OSError:pass
            if cls.process.poll() is not None:raise RuntimeError((cls.work/'log').read_text())
            time.sleep(.1)
        else:
            cls.process.terminate();cls.process.wait(timeout=5);raise RuntimeError('Gateway did not start')

    @classmethod
    def tearDownClass(cls):
        cls.process.terminate();cls.process.wait(timeout=5);cls.log.close();cls.temp.cleanup()

    def client(self,name='snooze'):
        c=client_module.Client(self.endpoint+'/mcp/'+name,self.token);c.initialize();return c

    def test_auth_and_health(self):
        self.assertEqual(self.health['read_only'],not self.askfirst)
        for path in ['/health','/mcp/snooze']:
            for token in ['', 'incorrect']:
                req=urllib.request.Request(self.endpoint+path,headers={'Authorization':'Bearer '+token})
                with self.assertRaises(urllib.error.HTTPError) as error:urllib.request.urlopen(req,timeout=2)
                self.assertEqual(error.exception.code,401)

    def test_read_and_structured_result(self):
        c=self.client()
        tools=c.send('tools/list',{})
        self.assertEqual(set(tool['name'] for tool in tools['tools']),{'scheduler_health','schedule_check','gateway_write_status'} if self.askfirst else {'scheduler_health'})
        r=c.send('tools/call',{'name':'scheduler_health','arguments':{}})
        self.assertFalse(r.get('isError'))
        self.assertEqual(r['structuredContent'],{'synthetic':True})

    def test_forged_approval_cannot_write(self):
        for tool in ['schedule_check','cancel_job','not_a_tool']:
            body={'jsonrpc':'2.0','id':42,'method':'tools/call','params':{'name':tool,'arguments':{}}}
            req=urllib.request.Request(self.endpoint+'/mcp/snooze',data=json.dumps(body).encode(),headers={
                'Authorization':'Bearer '+self.token,'X-Gateway-Write-Approval':tool,
                'Content-Type':'application/json','Accept':'application/json, text/event-stream',
                'MCP-Protocol-Version':'2025-11-25'})
            with urllib.request.urlopen(req,timeout=3) as response:
                r=client_module.Client.read_result(response,42)
            self.assertTrue(r['isError'])
            self.assertFalse(self.marker.exists())

    def test_empty_repository_selection(self):
        c=self.client('repolens')
        tools=c.send('tools/list',{})
        self.assertEqual(set(t['name'] for t in tools['tools']),g.REPO_METADATA | ({'gateway_write_status'} if self.askfirst else set()))
        r=c.send('tools/call',{'name':'get_selected_repositories','arguments':{}})
        self.assertEqual(json.loads(r['content'][0]['text']),[])
        r=c.send('tools/call',{'name':'get_pr_diff','arguments':{'pr_id':'1'}})
        self.assertTrue(r['isError'])


if __name__=='__main__': unittest.main(verbosity=2)
