"""Real Git operations in disposable local repositories; no user repo or network push."""
import asyncio
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from task_finisher import TaskFinisher


class FinisherTests(unittest.IsolatedAsyncioTestCase):
    def git(self,root,*args):
        result=subprocess.run(['git','-c','core.hooksPath=/dev/null',*args],cwd=root,capture_output=True)
        if result.returncode:raise RuntimeError(result.stderr.decode())
        return result.stdout.decode().strip()

    async def asyncSetUp(self):
        self.temp=tempfile.TemporaryDirectory();self.root=Path(self.temp.name)
        self.source=self.root/'source';self.source.mkdir()
        self.git(self.source,'init','-b','main')
        for key,value in [('user.name','Synthetic Test'),('user.email','synthetic@example.invalid')]:self.git(self.source,'config',key,value)
        for name in ['README.md','staged.txt','unstaged.txt']:(self.source/name).write_text('original\n')
        self.git(self.source,'add','.');self.git(self.source,'commit','-m','initial')
        self.base=self.git(self.source,'rev-parse','HEAD')
        self.remote=self.root/'remote.git';self.git(self.root,'init','--bare',str(self.remote))
        self.git(self.source,'remote','add','origin',str(self.remote));self.git(self.source,'push','-u','origin','main')
        self.worker=self.root/'worker';self.git(self.root,'clone',str(self.source),str(self.worker))
        (self.worker/'README.md').write_text('completed task\n')
        (self.worker/'assets').mkdir();(self.worker/'assets/banner.bin').write_bytes(b'\0synthetic binary\xff')
        self.git(self.worker,'add','-A')
        self.artifact=self.root/'artifacts';self.artifact.mkdir()
        patch=subprocess.check_output(['git','diff','--cached','--binary','--full-index',self.base],cwd=self.worker)
        (self.artifact/'changes.patch').write_bytes(patch)
        self.task={'id':'synthetic-task','status':'completed','input':{'cwd':str(self.source)},'artifactDir':str(self.artifact),'baseCommit':self.base}
        self.finisher=TaskFinisher({'command':'unused','args':['serve']})
        async def cli(command,task_id):
            self.assertEqual(task_id,self.task['id'])
            if command=='get':return self.task
            if command=='apply':
                await self.finisher.git(str(self.source),'apply','--binary','-',data=patch)
                return 'applied'
            self.fail('Unexpected native command')
        self.finisher.cli=cli

    async def asyncTearDown(self):self.temp.cleanup()

    async def test_apply_commit_push_preserves_unrelated_staged_and_unstaged_changes(self):
        (self.source/'staged.txt').write_text('user staged\n');self.git(self.source,'add','staged.txt')
        (self.source/'unstaged.txt').write_text('user unstaged\n')
        result=await self.finisher.finish(self.task['id'],commit=True,push=True,message='Complete requested documentation')
        self.assertTrue(result['applied']);self.assertTrue(result['committed']);self.assertTrue(result['pushed'])
        self.assertEqual(set(result['files']),{'README.md','assets/banner.bin'})
        self.assertEqual(self.git(self.source,'diff','--cached','--name-only'),'staged.txt')
        self.assertEqual((self.source/'staged.txt').read_text(),'user staged\n')
        self.assertEqual((self.source/'unstaged.txt').read_text(),'user unstaged\n')
        self.assertEqual(self.git(self.source,'show','HEAD:staged.txt'),'original')
        self.assertEqual(self.git(self.remote,'rev-parse','refs/heads/main'),result['commit'])
        self.assertEqual(set(self.git(self.source,'diff-tree','--no-commit-id','--name-only','-r','HEAD').splitlines()),{'README.md','assets/banner.bin'})

    async def test_apply_without_commit_does_not_touch_index_or_publish(self):
        result=await self.finisher.finish(self.task['id'])
        self.assertTrue(result['applied']);self.assertFalse(result['committed']);self.assertFalse(result['pushed'])
        self.assertEqual(self.git(self.source,'rev-parse','HEAD'),self.base)
        self.assertEqual(self.git(self.source,'diff','--cached','--name-only'),'')
        self.assertEqual((self.source/'README.md').read_text(),'completed task\n')

    async def test_conflicting_user_changes_are_not_overwritten(self):
        (self.source/'README.md').write_text('concurrent user change\n')
        with self.assertRaises(ValueError):await self.finisher.finish(self.task['id'])
        self.assertEqual((self.source/'README.md').read_text(),'concurrent user change\n')
        self.assertEqual(self.git(self.source,'rev-parse','HEAD'),self.base)

    async def test_staged_task_files_block_publication_before_applying(self):
        (self.source/'README.md').write_text('user staged change\n');self.git(self.source,'add','README.md')
        with self.assertRaises(ValueError):await self.finisher.finish(self.task['id'],push=True)
        self.assertEqual((self.source/'README.md').read_text(),'user staged change\n')
        self.assertFalse((self.source/'assets').exists())

    async def test_unfinished_tasks_are_not_applied(self):
        self.task['status']='running'
        with self.assertRaises(ValueError):await self.finisher.finish(self.task['id'])
        self.assertEqual((self.source/'README.md').read_text(),'original\n')
