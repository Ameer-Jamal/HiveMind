"""Create-only Markdown notes in one explicitly configured Obsidian inbox."""
import os
from pathlib import Path


def prepare_note(inbox, args, *, allow_existing=False):
    if not inbox:raise ValueError('Obsidian inbox is not configured.')
    if set(args) != {'filename','content'}:raise ValueError('Provide exactly filename and content.')
    filename=args['filename'];content=args['content']
    if (not isinstance(filename,str) or not filename.endswith('.md') or filename.startswith('.')
        or len(filename)>160 or any(c in filename for c in ('/','\\','\x00','\n','\r'))
        or Path(filename).name != filename):
        raise ValueError('Filename must be a single Markdown filename ending in .md, without directories or hidden names.')
    if not isinstance(content,str) or not content.strip() or len(content.encode())>200000:
        raise ValueError('Note content must be nonempty Markdown, at most 200,000 UTF-8 bytes.')
    root=Path(inbox)
    if not root.is_absolute() or root.is_symlink() or not root.parent.is_dir():
        raise ValueError('The configured Obsidian inbox must be a real directory directly inside an existing vault.')
    if not allow_existing and ((root/filename).exists() or (root/filename).is_symlink()):
        raise ValueError('A note already exists at that path; choose a new filename. Existing notes cannot be overwritten.')
    return {'path':str(root/filename),'content':content}


def create_note(inbox, args):
    root=Path(inbox)
    expected=prepare_note(inbox,{'filename':Path(args['path']).name,'content':args['content']})
    if expected != args:raise ValueError('Approved path does not match the configured inbox.')
    root.mkdir(mode=0o700,exist_ok=True)
    directory=os.open(root,os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    created=False
    filename=Path(args['path']).name
    try:
        fd=os.open(filename,os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,0o600,dir_fd=directory)
        created=True
        with os.fdopen(fd,'w',encoding='utf-8') as handle:
            handle.write(args['content']);handle.flush();os.fsync(handle.fileno())
        return {'created':True,'path':args['path'],'bytes':len(args['content'].encode())}
    except BaseException:
        if created:os.unlink(filename,dir_fd=directory)
        raise
    finally:os.close(directory)
