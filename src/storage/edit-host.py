"""Bounded file edit with inode/content revision and atomic no-overwrite publication."""
import os,sys,json,stat,hashlib,uuid,ctypes,fcntl,time
r=json.loads(sys.argv[1]);LIMIT=min(int(r.get('limit',524288)),150*1024*1024);SHA=r.get('sha');D=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW;fd=None;stage=None;capture=None
class Conflict(Exception):pass
def revision(data,s,parent):
 value={'dev':str(s.st_dev),'ino':str(s.st_ino),'size':str(s.st_size),'mtimeNs':str(s.st_mtime_ns),'mode':str(s.st_mode),'parentDev':str(parent.st_dev),'parentIno':str(parent.st_ino),'sha':hashlib.sha256(data).hexdigest()}
 return hashlib.sha256(json.dumps(value,separators=(',',':')).encode()).hexdigest()
def read(name):
 f=os.open(name,os.O_RDONLY|os.O_NOFOLLOW,dir_fd=fd)
 try:
  s=os.fstat(f)
  if not stat.S_ISREG(s.st_mode) or s.st_size>LIMIT or s.st_uid!=os.getuid():raise Conflict()
  parts=[];left=LIMIT+1
  while left>0:
   chunk=os.read(f,min(left,8388608))
   if not chunk:break
   parts.append(chunk);left-=len(chunk)
  data=b''.join(parts);after=os.fstat(f)
  if (s.st_size,s.st_mtime_ns)!=(after.st_size,after.st_mtime_ns):raise Conflict()
  return data,s
 finally:os.close(f)
def same(data,s,parent):
 return hashlib.sha256(data).hexdigest()==SHA if SHA else revision(data,s,parent)==r['revision']
def rename(old,new):
 libc=ctypes.CDLL(None,use_errno=True)
 if libc.renameat2(fd,old.encode(),fd,new.encode(),1):raise Conflict()
 os.fsync(fd)
def append_mode():
 # Annotated PDFs: verify the on-disk file is exactly the version the viewer
 # extended (size + SHA-256, streamed), then publish original+delta atomically.
 global fd,stage
 delta=sys.stdin.buffer.read(LIMIT+1)
 if len(delta)>LIMIT or len(delta)!=r['size']:raise Conflict()
 p=r['path'];fd=os.open('/',D)
 for part in os.path.dirname(p).split('/'):
  if not part:continue
  if part in ('.','..'):raise Conflict()
  n=os.open(part,D,dir_fd=fd);os.close(fd);fd=n
 deadline=time.monotonic()+30
 while True:
  try:fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB);break
  except BlockingIOError:
   if time.monotonic()>=deadline:raise
   time.sleep(0.2)
 name=os.path.basename(p)
 src=os.open(name,os.O_RDONLY|os.O_NOFOLLOW,dir_fd=fd)
 try:
  s=os.fstat(src)
  if not stat.S_ISREG(s.st_mode) or s.st_uid!=os.getuid() or s.st_size!=int(r['baseSize']):raise Conflict()
  stage='.axon-edit-'+uuid.uuid4().hex;out=os.open(stage,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=fd)
  h=hashlib.sha256()
  try:
   while True:
    chunk=os.read(src,8388608)
    if not chunk:break
    h.update(chunk);mv=memoryview(chunk)
    while mv:mv=mv[os.write(out,mv):]
   after=os.fstat(src)
   if (after.st_size,after.st_mtime_ns)!=(s.st_size,s.st_mtime_ns) or h.hexdigest()!=SHA:raise Conflict()
   mv=memoryview(delta)
   while mv:mv=mv[os.write(out,mv):]
   h.update(delta);os.fchmod(out,stat.S_IMODE(s.st_mode));os.fsync(out)
  finally:os.close(out)
 finally:os.close(src)
 now=os.stat(name,dir_fd=fd,follow_symlinks=False)
 if (now.st_ino,now.st_size,now.st_mtime_ns)!=(s.st_ino,s.st_size,s.st_mtime_ns):raise Conflict()
 os.rename(stage,name,src_dir_fd=fd,dst_dir_fd=fd);stage=None;os.fsync(fd)
 print(json.dumps({'ok':True,'sha':h.hexdigest(),'size':s.st_size+len(delta)}))
try:
 if r.get('append'):
  append_mode();raise SystemExit(0)
 data=sys.stdin.buffer.read(LIMIT+1)
 if len(data)>LIMIT or len(data)!=r['size']:raise Conflict()
 p=r['path'];fd=os.open('/',D)
 for part in os.path.dirname(p).split('/'):
  if not part:continue
  if part in ('.','..'):raise Conflict()
  n=os.open(part,D,dir_fd=fd);os.close(fd);fd=n
 # All AXON writers serialize on the stable directory inode. A second worker
 # must not capture a just-published file while the first reads its receipt.
 # External writers still use the revision/no-overwrite checks below.
 # Bounded wait: a stuck editor must not block every later save forever.
 deadline=time.monotonic()+30
 while True:
  try:fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB);break
  except BlockingIOError:
   if time.monotonic()>=deadline:raise
   time.sleep(0.2)
 name=os.path.basename(p);parent=os.fstat(fd);old=None;s=None
 # A crash between the capture and publish renames leaves the original hidden in
 # '.axon-edit-*.previous' with the visible name absent: restore the newest such
 # capture. Stale edit leftovers are garbage-collected after a week.
 try:os.stat(name,dir_fd=fd,follow_symlinks=False);present=True
 except FileNotFoundError:present=False
 captures=[];now=time.time()
 for entry in os.listdir(fd):
  if not entry.startswith('.axon-edit-'):continue
  try:es=os.stat(entry,dir_fd=fd,follow_symlinks=False)
  except FileNotFoundError:continue
  if entry.endswith('.previous') and not present:captures.append((es.st_mtime_ns,entry))
  elif now-es.st_mtime>604800:
   try:os.unlink(entry,dir_fd=fd)
   except OSError:pass
 if captures:
  captures.sort()
  try:rename(captures[-1][1],name);present=True
  except Conflict:pass
 try:old,s=read(name)
 except FileNotFoundError:
  if r['revision']!='missing':raise Conflict()
 if old is not None and not same(old,s,parent):raise Conflict()
 stage='.axon-edit-'+uuid.uuid4().hex;out=os.open(stage,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=fd)
 try:
  off=0
  while off<len(data):off+=os.write(out,data[off:])
  os.fchmod(out,stat.S_IMODE(s.st_mode) if s else int(r.get('newMode',0o600))&0o666);os.fsync(out)
 finally:os.close(out)
 if old is not None:
  capture=stage+'.previous';rename(name,capture);actual,current=read(capture)
  if not same(actual,current,parent):
   try:rename(capture,name);capture=None
   except:pass
   raise Conflict()
 try:rename(stage,name);stage=None
 except:
  if capture:
   try:rename(capture,name);capture=None
   except:pass
  raise
 if capture:os.unlink(capture,dir_fd=fd);capture=None;os.fsync(fd)
 actual,s=read(name);print(json.dumps({'ok':True,'revision':revision(actual,s,parent),'sha':hashlib.sha256(actual).hexdigest()}))
except SystemExit:raise
except Conflict:print(json.dumps({'ok':False,'conflict':True,'error':'El archivo, contenido o destino cambió. Se conservó la edición concurrente; recargá y compará antes de guardar.'}))
except:print(json.dumps({'ok':False,'error':'No se pudo publicar la edición de forma atómica. Revisá permisos y cualquier original conservado.'}))
finally:
 if fd is not None:
  if stage:
   try:os.unlink(stage,dir_fd=fd)
   except:pass
  os.close(fd)
