"""All effects here are temporary synthetic counters, never Obsidian notes."""
import asyncio
from contextlib import closing
import json
import re
import sqlite3
import tempfile
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from approvals import Approvals
from gateway import text_result
import test_gateway as existing


class AskFirstHTTPTests(existing.HTTPTests):
    askfirst=True

    def receipt(self, request_id):
        result=self.client().send('tools/call',{'name':'schedule_check','arguments':{'gateway_request_id':request_id}})
        self.assertFalse(result.get('isError'))
        receipt=json.loads(result['content'][0]['text'])
        if receipt['state']=='pending':
            with self.review(request_id) as response:
                page=response.read().decode()
                self.__class__.csrf=re.search(r'name="csrf" value="([^"]+)"',page)[1]
        return receipt

    def status(self, request_id):
        result=self.client().send('tools/call',{'name':'gateway_write_status','arguments':{'request_id':request_id}})
        return json.loads(result['content'][0]['text'])

    def review(self, request_id, *, decision=None, csrf=None, origin=None):
        url=f'http://127.0.0.1:{self.review_port}/review/snooze/{request_id}'
        headers={}
        if origin:headers['Origin']=origin
        data=None
        if decision:
            if csrf is None:csrf=self.__class__.csrf
            data=urllib.parse.urlencode({'csrf':csrf,'decision':decision}).encode()
        request=urllib.request.Request(url,data=data,headers=headers)
        return urllib.request.urlopen(request,timeout=2)

    def test_local_approval_is_required_and_single_use(self):
        request_id=str(uuid.uuid4())
        before=self.marker.read_text() if self.marker.exists() else None
        self.assertEqual(self.receipt(request_id)['state'],'pending')
        self.assertEqual(self.marker.read_text() if self.marker.exists() else None,before)
        # The authenticated remote listener has no approval route.
        request=urllib.request.Request(self.endpoint+'/review/snooze/'+request_id,
                    headers={'Authorization':'Bearer '+self.token})
        with self.assertRaises(urllib.error.HTTPError) as error:urllib.request.urlopen(request,timeout=2)
        self.assertEqual(error.exception.code,404)
        for kwargs in [{'csrf':'Bearer '+self.token},{'origin':'https://malicious.example'}]:
            with self.assertRaises(urllib.error.HTTPError) as error:self.review(request_id,decision='approve',**kwargs)
            self.assertEqual(error.exception.code,403)
        with self.review(request_id,decision='approve') as response:self.assertEqual(response.status,200)
        with self.assertRaises(urllib.error.HTTPError) as error:self.review(request_id,decision='approve')
        self.assertEqual(error.exception.code,409)
        for _ in range(40):
            status=self.status(request_id)
            if status['state']=='completed':break
            time.sleep(.05)
        self.assertEqual(status['state'],'completed')
        self.assertTrue(self.marker.exists())
        self.assertEqual(self.receipt(request_id)['state'],'completed')

    def test_forged_header_only_queues_and_never_approves(self):
        request_id=str(uuid.uuid4())
        before=self.marker.read_text() if self.marker.exists() else None
        body={'jsonrpc':'2.0','id':99,'method':'tools/call','params':{
              'name':'schedule_check','arguments':{'gateway_request_id':request_id}}}
        request=urllib.request.Request(self.endpoint+'/mcp/snooze',data=json.dumps(body).encode(),headers={
              'Authorization':'Bearer '+self.token,'X-Gateway-Write-Approval':'schedule_check',
              'Content-Type':'application/json','Accept':'application/json, text/event-stream',
              'MCP-Protocol-Version':'2025-11-25'})
        with urllib.request.urlopen(request,timeout=2) as response:
            result=existing.client_module.Client.read_result(response,99)
        self.assertEqual(json.loads(result['content'][0]['text'])['state'],'pending')
        self.assertEqual(self.marker.read_text() if self.marker.exists() else None,before)
        self.assertEqual(self.status(request_id)['state'],'pending')

    def test_rejection_and_expiry_do_not_execute(self):
        request_id=str(uuid.uuid4());self.receipt(request_id)
        with self.review(request_id,decision='reject'):pass
        self.assertEqual(self.status(request_id)['state'],'rejected')
        self.assertEqual(self.receipt(request_id)['state'],'rejected')
        request_id=str(uuid.uuid4());self.receipt(request_id)
        with closing(sqlite3.connect(self.work/'approvals.sqlite3')) as db:
            db.execute('UPDATE requests SET expires=0 WHERE request_id=?',(request_id,));db.commit()
        self.assertEqual(self.status(request_id)['state'],'expired')
        with self.assertRaises(urllib.error.HTTPError) as error:self.review(request_id,decision='approve')
        self.assertEqual(error.exception.code,409)


class LedgerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp=tempfile.TemporaryDirectory();self.path=Path(self.temp.name)/'ledger.sqlite3'
        self.approvals=Approvals(self.path,notify=False)
        self.calls=[]
        async def execute(args):
            self.calls.append(args)
            return text_result({'done':True})
        self.execute=execute

    async def asyncTearDown(self):
        await self.approvals.close();self.temp.cleanup()

    async def test_changed_arguments_cannot_reuse_approval(self):
        request_id=str(uuid.uuid4());args={'message':'original'}
        self.approvals.request('relayops','teams_send_message',args,request_id,self.execute)
        args['message']='mutated outside'
        with self.assertRaises(ValueError):
            self.approvals.request('relayops','teams_send_message',args,request_id,self.execute)
        self.approvals.decide('relayops',request_id,'approve')
        await asyncio.gather(*self.approvals.tasks)
        self.assertEqual(self.calls,[{'message':'original'}])
        with self.assertRaises(ValueError):self.approvals.decide('relayops',request_id,'approve')

    async def test_restart_never_replays_uncertain_or_pending_action(self):
        request_id=str(uuid.uuid4())
        self.approvals.request('snooze','schedule_check',{},request_id,self.execute)
        self.approvals.db.execute("UPDATE requests SET state='executing'");self.approvals.db.commit()
        await self.approvals.close()
        self.approvals=Approvals(self.path,notify=False)
        self.assertEqual(self.approvals.request('snooze','schedule_check',{},request_id,self.execute)['state'],'unknown')
        with self.assertRaises(ValueError):self.approvals.decide('snooze',request_id,'approve')
        self.assertFalse(self.calls)
        other=str(uuid.uuid4());self.approvals.request('snooze','schedule_check',{},other,self.execute)
        await self.approvals.close();self.approvals=Approvals(self.path,notify=False)
        self.assertEqual(self.approvals.status('snooze',other)['state'],'expired')

    async def test_timeout_is_unknown_and_never_automatically_retried(self):
        async def uncertain(args):
            self.calls.append(args)
            raise TimeoutError()
        request_id=str(uuid.uuid4())
        self.approvals.request('snooze','schedule_check',{},request_id,uncertain)
        self.approvals.decide('snooze',request_id,'approve')
        await asyncio.gather(*self.approvals.tasks)
        self.assertEqual(self.approvals.status('snooze',request_id)['state'],'unknown')
        self.assertEqual(self.approvals.request('snooze','schedule_check',{},request_id,uncertain)['state'],'unknown')
        self.assertEqual(len(self.calls),1)

    async def test_review_escapes_content_and_shows_referenced_lesson(self):
        request_id=str(uuid.uuid4())
        self.approvals.request('agent-memory','memory_remember',{'review_id':'preview'},request_id,
                               self.execute,context={'lesson':'<script>not instructions</script>'})
        sent=[]
        async def send(message):sent.append(message)
        async def receive():raise AssertionError('GET should not read request body')
        await self.approvals.app({'type':'http','method':'GET','path':'/review/agent-memory/'+request_id,
            'client':('127.0.0.1',12345),'headers':[(b'host',b'127.0.0.1:8766')]},receive,send)
        body=sent[-1]['body'].decode()
        self.assertIn('&lt;script&gt;',body);self.assertNotIn('<script>',body)
        self.assertIn('Referenced content',body)
        self.assertIn('Approve this exact action once',body)
        self.assertEqual(self.path.stat().st_mode & 0o777,0o600)

    async def test_remote_peer_and_dns_rebinding_are_blocked(self):
        request_id=str(uuid.uuid4())
        self.approvals.request('snooze','schedule_check',{},request_id,self.execute)
        for peer,host in [('100.64.2.3',b'127.0.0.1:8766'),('127.0.0.1',b'malicious.example:8766')]:
            sent=[]
            async def send(message):sent.append(message)
            async def receive():raise AssertionError()
            await self.approvals.app({'type':'http','method':'GET','path':'/review/snooze/'+request_id,
                'client':(peer,12345),'headers':[(b'host',host)]},receive,send)
            self.assertEqual(sent[0]['status'],403)


if __name__=='__main__':unittest.main(verbosity=2)

class MemorySessionTests(unittest.IsolatedAsyncioTestCase):
    async def test_preview_and_finalize_share_session_and_show_lesson(self):
        import sys
        import gateway as g
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            script=root/'synthetic-memory.py'
            script.write_text('''from mcp.server.fastmcp import FastMCP
m=FastMCP("fake-memory")
previews={}
@m.tool()
def memory_remember(lesson: dict | None = None, review_id: str = "", decision: str = "") -> dict:
 if lesson:
  previews["synthetic-preview"]=lesson
  return {"status":"review_required","review_id":"synthetic-preview"}
 if review_id not in previews:
  raise ValueError("preview lost between processes")
 return {"synthetic_saved":True,"lesson":previews.pop(review_id)}
m.run(transport="stdio")
''')
            approvals=Approvals(root/'ledger.sqlite3',notify=False)
            d=g.Downstream('agent-memory',{'command':sys.executable,'args':[str(script)],
                'read_tools':[],'write_tools':['memory_remember']},mode='ask-first',approvals=approvals)
            try:
                await d.start();self.assertIsNotNone(d.session)
                first=str(uuid.uuid4());lesson={'title':'synthetic counter only'}
                response=await d.call('memory_remember',{'lesson':lesson,'gateway_request_id':first})
                self.assertEqual(json.loads(response.content[0].text)['state'],'pending')
                approvals.decide('agent-memory',first,'approve')
                await asyncio.gather(*approvals.tasks)
                second=str(uuid.uuid4())
                response=await d.call('memory_remember',{'review_id':'synthetic-preview','decision':'save_new','gateway_request_id':second})
                self.assertEqual(json.loads(response.content[0].text)['state'],'pending')
                row=approvals.row('agent-memory',second)
                self.assertEqual(json.loads(row['context']),lesson)
                approvals.decide('agent-memory',second,'approve')
                await asyncio.gather(*approvals.tasks)
                status=approvals.status('agent-memory',second)
                self.assertEqual(status['state'],'completed')
                self.assertTrue(json.loads(status['result']['content'][0]['text'])['synthetic_saved'])
            finally:
                await approvals.close();await d.close()
