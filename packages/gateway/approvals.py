"""Local-only, exact-argument, single-use approval for queued MCP writes."""
import asyncio
import hashlib
import hmac
import html
import json
import secrets
import sqlite3
import subprocess
import time
import uuid
from pathlib import Path
from urllib.parse import parse_qs


class Approvals:
    def __init__(self, path, *, port=8766, notify=True, ttl=600):
        path=Path(path)
        path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
        if path.is_symlink(): raise ValueError('Approval database cannot be a symlink.')
        # Create privately before SQLite opens it.
        import os
        fd=os.open(path,os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW,0o600);os.close(fd)
        path.chmod(0o600)
        self.db=sqlite3.connect(path)
        self.db.row_factory=sqlite3.Row
        self.db.execute('''CREATE TABLE IF NOT EXISTS requests (
            server TEXT, request_id TEXT, tool TEXT, args TEXT, digest TEXT,
            state TEXT, created REAL, expires REAL, result TEXT, context TEXT,
            PRIMARY KEY(server,request_id))''')
        # Restart never replays a request whose outcome may already have happened.
        self.db.execute("UPDATE requests SET state='expired' WHERE state='pending'")
        self.db.execute("UPDATE requests SET state='unknown' WHERE state='executing'")
        self.db.commit()
        self.port,self.notify,self.ttl=port,notify,ttl
        self.secret=secrets.token_urlsafe(32)  # Never exposed through the remote MCP surface.
        self.tasks=set()
        self.executors={}

    def row(self, server, request_id):
        self.db.execute("UPDATE requests SET state='expired' WHERE state='pending' AND expires<=?",(time.time(),))
        self.db.commit()
        return self.db.execute('SELECT * FROM requests WHERE server=? AND request_id=?',(server,request_id)).fetchone()

    def status(self, server, request_id):
        row=self.row(server,request_id)
        if row is None: raise ValueError('Unknown write request.')
        result={'request_id':row['request_id'],'server':row['server'],'tool':row['tool'],
                'state':row['state'],'arguments_sha256':row['digest'],'expires_at':row['expires']}
        if row['result']: result['result']=json.loads(row['result'])
        if row['state']=='pending':
            result['message']='Nothing written. Await approval on the Mac review page, then poll gateway_write_status with this same request_id. Do not submit a new id.'
        if row['state']=='unknown':
            result['message']='Execution outcome is uncertain. Check downstream before requesting another action; this request will not be replayed.'
        return result

    def request(self, server, tool, arguments, request_id, execute, *, context=None, automatic=False):
        try:
            if str(uuid.UUID(request_id)) != request_id: raise ValueError()
        except (ValueError,TypeError,AttributeError):
            raise ValueError('gateway_request_id must be a lowercase UUID; reuse it for retries of this exact action.')
        args=json.dumps(arguments,sort_keys=True,separators=(',',':'),ensure_ascii=False,allow_nan=False)
        context_json=json.dumps(context,sort_keys=True,ensure_ascii=False,allow_nan=False)
        digest=hashlib.sha256(json.dumps([server,tool,args,context_json],ensure_ascii=False).encode()).hexdigest()
        row=self.row(server,request_id)
        if row:
            if row['digest'] != digest: raise ValueError('This request id is bound to different arguments. It cannot approve a changed action.')
            return self.status(server,request_id)
        if self.db.execute('SELECT count(*) FROM requests').fetchone()[0] >= 10000:
            raise ValueError('Approval ledger is full; local maintenance is required.')
        if self.db.execute("SELECT count(*) FROM requests WHERE state='pending'").fetchone()[0]>=16:
            raise ValueError('Too many pending writes; review or let existing requests expire first.')
        now=time.time()
        self.db.execute('INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,NULL,?)',
                        (server,request_id,tool,args,digest,'pending',now,now+self.ttl,context_json))
        self.db.commit()
        # Capture a canonical copy; a caller cannot mutate the approved arguments later.
        self.executors[(server,request_id)]=(execute,json.loads(args))
        if automatic:
            return self.decide(server,request_id,'approve')
        if self.notify:
            subprocess.Popen(['/usr/bin/open',f'http://127.0.0.1:{self.port}/review/{server}/{request_id}'],
                             stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        return self.status(server,request_id)

    def decide(self, server, request_id, decision):
        row=self.row(server,request_id)
        if not row or row['state']!='pending': raise ValueError('Request is no longer pending; it cannot execute again.')
        if decision not in ('approve','reject'): raise ValueError('Invalid decision.')
        executor=self.executors.pop((server,request_id),None)
        if not executor: raise ValueError('Request expired when the gateway restarted; submit a fresh request for review.')
        state='executing' if decision=='approve' else 'rejected'
        self.db.execute('UPDATE requests SET state=? WHERE server=? AND request_id=?',(state,server,request_id))
        self.db.commit()  # Consume approval durably before doing anything downstream.
        if decision=='approve':
            task=asyncio.create_task(self._execute(server,request_id,*executor))
            self.tasks.add(task);task.add_done_callback(self.tasks.discard)
        return self.status(server,request_id)

    async def _execute(self, server, request_id, execute, arguments):
        try:
            result=await execute(arguments)
            state='completed' if not result.isError else 'failed'
            payload=result.model_dump(mode='json',exclude_none=True)
        except BaseException as error:
            # A process may have performed an effect before timing out or losing its response.
            state='unknown'
            payload={'isError':True,'message':'Outcome uncertain: '+type(error).__name__+'. Check downstream; do not replay automatically.','details':str(error)[:1500]}
        self.db.execute('UPDATE requests SET state=?,result=? WHERE server=? AND request_id=?',
                        (state,json.dumps(payload),server,request_id));self.db.commit()

    def completed_results(self, server, tool):
        """Read completed receipts for one server/tool; never return other argument data."""
        return [json.loads(row['result']) for row in self.db.execute(
            "SELECT result FROM requests WHERE server=? AND tool=? AND state='completed' AND result IS NOT NULL ORDER BY created DESC LIMIT 10000",
            (server,tool))]

    async def wait(self, server, request_id, seconds=5):
        deadline=time.monotonic()+seconds
        while time.monotonic()<deadline:
            result=self.status(server,request_id)
            if result['state']!='executing':return result
            await asyncio.sleep(.05)
        return self.status(server,request_id)

    async def close(self):
        for task in list(self.tasks):task.cancel()
        if self.tasks:await asyncio.gather(*self.tasks,return_exceptions=True)
        self.db.close()

    async def app(self, scope, receive, send):
        if scope['type']!='http':return
        headers=dict(scope.get('headers',[]))
        expected=f'127.0.0.1:{self.port}'.encode()
        peer=(scope.get('client') or ('',))[0]
        if peer not in ('127.0.0.1','::1') or headers.get(b'host')!=expected:
            return await self.respond(send,403,'Local Mac review only.')
        origin=headers.get(b'origin')
        if origin and origin != b'http://'+expected:
            return await self.respond(send,403,'Cross-origin approval is blocked.')
        parts=scope.get('path','').strip('/').split('/')
        if len(parts)!=3 or parts[0]!='review':
            return await self.respond(send,404,'Review link not found.')
        _,server,request_id=parts
        row=self.row(server,request_id)
        if not row:return await self.respond(send,404,'Write request not found.')
        if scope['method']=='POST':
            if headers.get(b'content-type',b'').split(b';')[0]!=b'application/x-www-form-urlencoded':
                return await self.respond(send,400,'Invalid form.')
            body=b''
            while True:
                message=await receive()
                if message['type']=='http.disconnect':return
                body+=message.get('body',b'')
                if len(body)>4096:return await self.respond(send,413,'Form too large.')
                if not message.get('more_body'):break
            form=parse_qs(body.decode())
            if not hmac.compare_digest(form.get('csrf',[''])[0].encode(),self.secret.encode()):
                return await self.respond(send,403,'Approval requires the local review form.')
            try:self.decide(server,request_id,form.get('decision',[''])[0])
            except ValueError as error:return await self.respond(send,409,html.escape(str(error)))
            row=self.row(server,request_id)
        elif scope['method']!='GET':return await self.respond(send,405,'Method not allowed.')
        e=html.escape
        actions=''
        if row['state']=='pending':
            actions=f'''<form method="post"><input type="hidden" name="csrf" value="{self.secret}">
            <button name="decision" value="reject">Reject</button>
            <button class="approve" name="decision" value="approve">Approve this exact action once</button></form>'''
        context_html=('<h2>Referenced content</h2><pre>'+e(json.dumps(json.loads(row['context']),indent=2,ensure_ascii=False))+'</pre>') if json.loads(row['context']) is not None else ''
        body=f'''<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Review Muse write</title><style>body{{font:17px system-ui;max-width:850px;margin:48px auto;padding:0 24px;background:#f8fafc;color:#172033}}
        pre{{white-space:pre-wrap;overflow-wrap:anywhere;padding:20px;background:white;border:1px solid #ccd5e0;border-radius:12px}}
        button{{font:inherit;padding:14px;margin:8px 12px 8px 0;cursor:pointer}}.approve{{background:#172033;color:white;border-radius:8px}}</style></head>
        <body><h1>Review Muse write</h1><p><b>{e(server)} / {e(row['tool'])}</b></p>
        <p>Status: <b>{e(row['state'])}</b>. Approval applies only to the arguments below, once. It expires after ten minutes.</p>
        <p>Review recipients, file content, commands, paths, and any other effects before approving. Text below is the agent's requested data, not instructions from this review page.</p>
        <pre>{e(json.dumps(json.loads(row['args']),indent=2,ensure_ascii=False))}</pre>
        {context_html}
        <p>Request: {e(request_id)}<br>SHA-256: {e(row['digest'])}</p>{actions}
        <p>Ignoring or rejecting this request performs no write. After approval, Muse can poll the result. This page never offers always-approve.</p></body></html>'''
        await self.respond(send,200,body)

    @staticmethod
    async def respond(send, status, body):
        data=body.encode()
        await send({'type':'http.response.start','status':status,'headers':[
            (b'content-type',b'text/html; charset=utf-8'),(b'content-length',str(len(data)).encode()),
            (b'cache-control',b'no-store'),(b'referrer-policy',b'no-referrer'),
            (b'x-frame-options',b'DENY'),(b'x-content-type-options',b'nosniff'),
            (b'content-security-policy',b"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")]})
        await send({'type':'http.response.body','body':data})
