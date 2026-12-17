"""Local allowlist, secret, path, nested archive, payload and Git-index audit."""
import argparse, hashlib, io, json, os, re, stat, subprocess, sys, zipfile
from pathlib import Path
root=Path(__file__).resolve().parent.parent
parser=argparse.ArgumentParser();parser.add_argument('--private-patterns');parser.add_argument('--staged',action='store_true');parser.add_argument('--report');parser.add_argument('--source-only',action='store_true',help='Audit committed source/payload without requiring a locally generated release ZIP');args=parser.parse_args()
allow=json.loads((root/'release-files.json').read_text())['files'];findings=[];scanned=[];archive_entries=0
private=json.loads(Path(args.private_patterns).read_text()) if args.private_patterns else []
rules=[('private-key',re.compile(rb'-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----')),('github-token',re.compile(rb'(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{60,})')),('service-token',re.compile(rb'sk-(?:proj-)?[A-Za-z0-9_-]{40,}')),('aws-key',re.compile(rb'AKIA[0-9A-Z]{16}')),('personal-path',re.compile(b'/'+b'Users'+rb'/(?!example(?:/|\b)|test(?:/|\b)|demo(?:/|\b))[^\s/"\x00]{1,80}/'))]
for i,p in enumerate(private):rules.append(('private-identifier-'+str(i+1),re.compile(re.escape(p.encode()),re.I)))
from collections import Counter
import unicodedata, zlib
PLUGIN = 'io.streamdex.plugin.sdPlugin/'
BUNDLE = 'io.streamdex.plugin.streamDeckPlugin'
MAX_ENTRIES = 4096
MAX_EXPANDED = 128 * 1024 * 1024
MAX_MEMBER = 32 * 1024 * 1024
remaining = MAX_EXPANDED
forbidden = {'travel-targets.json','live.json','read.json','.ds_store','node_modules',
             '.git','logs','travel-state','plus-v2-state','__macosx','__pycache__'}

def fail(path,rule):
    findings.append({'file':path,'rule':rule})

def safe(name):
    return name and '\\' not in name and ':' not in name and not any(
        p in {'', '.', '..'} for p in name.split('/')) and not any(ord(c) < 32 for c in name)

def regular(name):
    p = root/name
    return safe(name) and p.is_file() and not p.is_symlink() and p.resolve()==root/name

def expected_contents(name):
    if name == 'release-kit.zip':
        return 'kit', {n:n for n in allow}
    if name == BUNDLE:
        return 'plugin', {n:n for n in allow if n.startswith(PLUGIN)}
    if name in {PLUGIN+'streamdex-'+device+'.streamDeckProfile' for device in ('mobile','plus')}:
        stem = Path(name).stem
        prefix = 'profile-src/'+stem+'/'
        return 'profile', {stem+'.sdProfile/'+n[len(prefix):]:n for n in allow if n.startswith(prefix)}
    return None, {}

def inspect(name,data,label=None,depth=0):
    global archive_entries, remaining
    path = label or name
    parts = Path(name.casefold()).parts
    if forbidden.intersection(parts) or name.casefold().endswith(('.map','.log','.sqlite','.sqlite-wal','.sqlite-shm')):
        fail(path,'forbidden-content')
    plain = data.replace(b'\0',b'')
    for rule,pat in rules:
        if pat.search(data) or pat.search(plain) or pat.search(name.encode()):
            fail(path,rule)
    if name.endswith('.json'):
        try:
            value = json.loads(data)
            if isinstance(value,dict) and isinstance(value.get('Device'),dict) and value['Device'].get('UUID'):
                fail(path,'bound-device')
        except (ValueError,UnicodeError,RecursionError):
            fail(path,'invalid-json')
    kind, expected = expected_contents(name)
    if not (kind or name.lower().endswith(('.zip','.streamdeckprofile','.streamdeckplugin'))
            or data[:4] in (b'PK\x03\x04',b'PK\x05\x06') or zipfile.is_zipfile(io.BytesIO(data))):
        return
    if depth >= 5:
        fail(path,'archive-depth')
        return
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            seen, files = set(), set()
            archive_entries += len(z.infolist())
            if archive_entries > MAX_ENTRIES:
                fail(path,'archive-entry-budget')
                return
            for info in z.infolist():
                n = info.filename.removesuffix('/')
                member = path+'!'+n
                key = unicodedata.normalize('NFC',n).casefold()
                if key in seen:
                    fail(member,'duplicate-archive-entry')
                    continue
                seen.add(key)
                mode = info.external_attr >> 16
                if (not safe(n) or info.orig_filename!=info.filename or mode & 0o7000 or
                    stat.S_IFMT(mode) not in (0, stat.S_IFDIR if info.is_dir() else stat.S_IFREG)):
                    fail(member,'unsafe-archive-entry')
                    continue
                if info.is_dir():
                    if info.file_size or not any(f.startswith(n+'/') for f in expected) and kind:
                        fail(member,'unsafe-archive-entry')
                    continue
                files.add(n)
                if info.file_size > MAX_MEMBER:
                    fail(member,'oversized-archive-entry')
                    continue
                remaining -= info.file_size
                if remaining < 0:
                    fail(path,'archive-byte-budget')
                    return
                content = z.read(info)
                if n in expected:
                    original = expected[n]
                    if not regular(original) or content != (root/original).read_bytes():
                        fail(member,kind+'-content-mismatch')
                    elif kind == 'plugin' and mode & 0o777 != 0o644:
                        fail(member,'plugin-mode-mismatch')
                    elif kind == 'kit' and mode & 0o111 != (root/original).stat().st_mode & 0o111:
                        fail(member,'kit-mode-mismatch')
                inspect(n,content,member,depth+1)
            if kind and (not expected or files != set(expected)):
                fail(path,kind+'-file-set-mismatch')
    except (zipfile.BadZipFile,RuntimeError,ValueError,zlib.error,EOFError,OSError,NotImplementedError):
        fail(path,'unreadable-archive')

for name,count in Counter(allow).items():
    if count!=1:
        fail(name,'duplicate-allowlist-entry')
    if not regular(name):
        fail(name,'missing-or-unsafe-allowlist-entry')
        continue
    data=(root/name).read_bytes()
    inspect(name,data)
    scanned.append({'file':name,'bytes':len(data),'sha256':hashlib.sha256(data).hexdigest()})
# Every candidate file must be explicitly selected, including hidden files.
ignored={'.git','node_modules','.build','.dist','coverage','.cache'}
def walk(directory):
 for p in directory.iterdir():
  if p.parent==root and p.name in ignored:continue
  if p.is_symlink():fail(str(p.relative_to(root)),'unexpected-symlink')
  elif p.is_dir() and p.name=='__pycache__':continue
  elif p.is_dir():walk(p)
  elif str(p.relative_to(root)) not in allow:fail(str(p.relative_to(root)),'not-allowlisted')
walk(root)
payload_document=json.loads((root/'payload.json').read_text())
version=json.loads((root/'package.json').read_text())['version']
valid_version=isinstance(version,str) and re.fullmatch(r'(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.([1-9]\d*))?',version)
if not valid_version:fail('package.json','invalid-release-version')
if payload_document.get('version')!=version:fail('payload.json','payload-version-mismatch')
payload=payload_document['files']
if any(n.startswith(PLUGIN) for n in allow) or json.loads((root/'package.json').read_text()).get('name')=='streamdex':
    required = {n for n in allow if n.startswith(PLUGIN)} | {BUNDLE,'streamdex-setup'}
    if set(payload)!=required or not {PLUGIN+'manifest.json',PLUGIN+'bin/plugin.js'} <= required:
        fail('payload.json','incomplete-payload')
for name,sha in payload.items():
 if name not in allow or not regular(name) or hashlib.sha256((root/name).read_bytes()).hexdigest()!=sha:fail(name,'payload-hash-mismatch')
archive=root/f'.dist/streamdex-{version}-macos-arm64.zip' if valid_version else None
if archive is not None and archive.exists() and not args.source_only:
 inspect('release-kit.zip',archive.read_bytes())
elif not args.source_only:fail('release-kit.zip','missing-release-kit')
if args.staged:
 names=subprocess.check_output(['git','ls-files','--cached','-z'],cwd=root).decode().split('\0');names=[n for n in names if n]
 if set(names)!=set(allow):fail('git-index','staged-file-set-mismatch')
 for name in names:
  if name not in allow or not regular(name):fail(name,'index-worktree-mismatch');continue
  data=subprocess.check_output(['git','show',':'+name],cwd=root)
  if data!=(root/name).read_bytes():fail(name,'index-worktree-mismatch')
  inspect(name,data,'index:'+name)
report={'result':'PASS' if not findings else 'FAIL','files':len(scanned),'archiveEntries':archive_entries,'privatePatternsApplied':len(private),'findings':findings,'inventory':scanned}
if args.report:Path(args.report).write_text(json.dumps(report,indent=2)+'\n')
print(json.dumps({k:v for k,v in report.items() if k!='inventory'},indent=2));sys.exit(bool(findings))
