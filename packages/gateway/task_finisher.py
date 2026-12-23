"""Finish only gateway-owned dispatcher tasks; no shell or force pushes."""
import asyncio
import json
import os
import re
import tempfile
from pathlib import Path


class TaskFinisher:
    def __init__(self, spec):
        self.spec=spec
        self.locks={}

    async def cli(self, command, task_id):
        args=list(self.spec['args'])
        if not args or args[-1]!='serve':raise ValueError('Dispatcher command must end with serve.')
        return json.loads(await self.run([self.spec['command'],*args[:-1],command,task_id],self.spec.get('cwd')))

    async def run(self, command, cwd=None, *, data=None, env=None, timeout=120):
        proc=await asyncio.create_subprocess_exec(*command,cwd=cwd,env=env,
                stdin=asyncio.subprocess.PIPE if data is not None else asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,stderr=asyncio.subprocess.PIPE)
        try:out,err=await asyncio.wait_for(proc.communicate(data),timeout)
        except BaseException:
            proc.kill();await proc.wait();raise
        if proc.returncode:raise RuntimeError(re.sub(r'(https?://)[^/@\s]+@',r'\1[redacted]@',err.decode(errors='replace')[-2000:]) or 'Command failed.')
        return out.decode()

    async def git(self, root, *args, data=None, env=None):
        return await self.run(['git','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',*args],root,data=data,env=env)

    async def matches(self, root, tree, paths):
        with tempfile.TemporaryDirectory(prefix='muse-compare-') as tmp:
            env={**os.environ,'GIT_INDEX_FILE':str(Path(tmp)/'index')}
            await self.git(root,'read-tree',tree,env=env)
            await self.git(root,'diff','--quiet','--',*paths,env=env)

    async def finish(self, task_id, *, commit=False, push=False, message=None):
        if message is not None and (not isinstance(message,str) or not message.strip() or len(message)>4000 or '\0' in message):
            raise ValueError('Invalid commit message.')
        if push:commit=True
        task=await self.cli('get',task_id)
        if task.get('status')!='completed':raise ValueError('Worker task is not completed; wait_task first.')
        root=str(Path(task['input']['cwd']).resolve())
        async with self.locks.setdefault(root,asyncio.Lock()):
            return await self._finish(task,root,commit,push,message)

    async def _finish(self, task, root, commit, push, message):
        if (await self.git(root,'rev-parse','--show-toplevel')).strip()!=root:
            raise ValueError('Task root is not a Git repository root.')
        artifact=Path(task['artifactDir'])
        patch=(artifact/'changes.patch').read_bytes()
        if not patch:return {'taskId':task['id'],'applied':False,'message':'Task produced no changes.'}
        base=task.get('baseCommit')
        if not base:raise ValueError('Task snapshot is unavailable.')
        # Derive exact touched paths and expected result from the recorded patch, not an agent's prose.
        with tempfile.TemporaryDirectory(prefix='muse-finish-') as tmp:
            env={**os.environ,'GIT_INDEX_FILE':str(Path(tmp)/'index')}
            await self.git(root,'read-tree',base,env=env)
            await self.git(root,'apply','--cached','--binary','-',data=patch,env=env)
            expected=(await self.git(root,'write-tree',env=env)).strip()
            paths=[p for p in (await self.git(root,'diff','--cached','--name-only','-z',base,'--',env=env)).split('\0') if p]
        if not paths:raise ValueError('Patch has no changed files.')
        branch=(await self.git(root,'symbolic-ref','--quiet','--short','HEAD')).strip() if commit else None
        if commit:
            # A snapshot may contain earlier user edits. Do not publish those as part of the task.
            if (await self.git(root,'diff','--name-only',base,'HEAD','--',*paths)).strip():
                raise ValueError('Task paths differ from the committed snapshot; existing user edits must be resolved before publishing.')
            if (await self.git(root,'diff','--cached','--name-only','--',*paths)).strip():
                raise ValueError('Task paths contain staged user edits; preserving them.')
        already_applied=False
        try:await self.git(root,'apply','--check','--binary','-',data=patch)
        except RuntimeError:
            # Only treat an exact expected result as already applied. Never overwrite conflicting edits.
            try:await self.matches(root,expected,paths)
            except RuntimeError:raise ValueError('Patch conflicts with current files; no files were overwritten.') from None
            already_applied=True
        if not already_applied:await self.cli('apply',task['id'])
        await self.matches(root,expected,paths)
        result={'taskId':task['id'],'applied':True,'already_applied':already_applied,'files':paths,'committed':False,'pushed':False}
        if commit:
            message=message or ('Complete dispatcher task '+task['id'][:8])
            if not isinstance(message,str) or not message.strip() or len(message)>4000 or '\0' in message:
                raise ValueError('Invalid commit message.')
            await self.git(root,'add','-A','--',*paths)
            # --only keeps unrelated staged changes out of this commit and preserves their staging.
            await self.git(root,'commit','--only','--message',message,'--',*paths)
            result.update(committed=True,commit=(await self.git(root,'rev-parse','HEAD')).strip(),branch=branch)
        if push:
            # Origin and the current branch only. No force, merge, remote edits, or credentials in arguments.
            await self.git(root,'push','--porcelain','origin','HEAD:refs/heads/'+branch)
            result['pushed']=True
        return result
