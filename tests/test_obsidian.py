"""Temporary synthetic vault only; no real note is created."""
import asyncio
import json
from pathlib import Path
import sys
import tempfile
import unittest
import uuid
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from approvals import Approvals
from gateway import Downstream
from obsidian_notes import prepare_note,create_note


class ObsidianTests(unittest.IsolatedAsyncioTestCase):
    async def test_note_waits_for_exact_approval_then_creates_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            inbox=Path(tmp)/'Muse Inbox'
            approvals=Approvals(Path(tmp)/'ledger.sqlite3',notify=False)
            d=Downstream('agent-memory',{'command':sys.executable,'read_tools':[],
                'write_tools':['obsidian_create_note'],'notes_inbox':str(inbox)},mode='ask-first',approvals=approvals)
            try:
                request_id=str(uuid.uuid4())
                args={'filename':'synthetic.md','content':'Synthetic counter fixture, outside the real vault.','gateway_request_id':request_id}
                result=await d.call('obsidian_create_note',args)
                self.assertEqual(json.loads(result.content[0].text)['state'],'pending')
                self.assertFalse(inbox.exists())
                row=approvals.row('agent-memory',request_id)
                self.assertEqual(json.loads(row['args']),{'path':str(inbox/'synthetic.md'),'content':args['content']})
                approvals.decide('agent-memory',request_id,'approve')
                await asyncio.gather(*approvals.tasks)
                self.assertEqual(approvals.status('agent-memory',request_id)['state'],'completed')
                self.assertEqual((inbox/'synthetic.md').read_text(),args['content'])
                with self.assertRaises(ValueError):
                    await d.call('obsidian_create_note',{**args,'gateway_request_id':str(uuid.uuid4()),'content':'overwrite'})
                self.assertEqual((inbox/'synthetic.md').read_text(),args['content'])
            finally:await approvals.close();await d.close()

    async def test_paths_symlinks_and_race_to_existing_file_are_blocked(self):
        with tempfile.TemporaryDirectory() as tmp:
            inbox=Path(tmp)/'Muse Inbox'
            for filename in ['../outside.md','/tmp/outside.md','.hidden.md','dir/note.md','dir\\note.md','note.txt']:
                with self.assertRaises(ValueError):prepare_note(inbox,{'filename':filename,'content':'x'})
            good=prepare_note(inbox,{'filename':'synthetic.md','content':'x'})
            inbox.mkdir();(inbox/'synthetic.md').write_text('existing')
            with self.assertRaises(ValueError):create_note(inbox,good)
            self.assertEqual((inbox/'synthetic.md').read_text(),'existing')
            link=Path(tmp)/'linked';link.symlink_to(inbox,target_is_directory=True)
            with self.assertRaises(ValueError):prepare_note(link,{'filename':'new.md','content':'x'})

    async def test_direct_note_executes_and_identical_retry_returns_completed(self):
        with tempfile.TemporaryDirectory() as tmp:
            inbox=Path(tmp)/'Muse Inbox'
            ledger=Approvals(Path(tmp)/'ledger',notify=False)
            d=Downstream('agent-memory',{'command':sys.executable,'read_tools':[],
                'write_tools':['obsidian_create_note'],'notes_inbox':str(inbox)},mode='direct',approvals=ledger)
            try:
                args={'filename':'synthetic.md','content':'Temporary synthetic fixture.','gateway_request_id':str(uuid.uuid4())}
                for _ in range(2):
                    result=await d.call('obsidian_create_note',args)
                    self.assertEqual(json.loads(result.content[0].text)['state'],'completed')
                self.assertEqual((inbox/'synthetic.md').read_text(),args['content'])
                self.assertEqual(len(list(inbox.iterdir())),1)
            finally:await ledger.close();await d.close()
