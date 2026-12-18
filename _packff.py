import os, shutil, subprocess, sys

OUT = os.path.abspath('bin/ffmpeg')
LIB = os.path.join(OUT, 'lib')
SRC_BINS = ['/opt/homebrew/bin/ffmpeg', '/opt/homebrew/bin/ffprobe']
SEARCH = [
    '/opt/homebrew/Cellar/ffmpeg/9.0.2/lib',
    '/opt/homebrew/lib',
    '/opt/homebrew/opt/openssl@3/lib',
    '/opt/homebrew/opt/x264/lib', '/opt/homebrew/opt/x265/lib',
    '/opt/homebrew/opt/lame/lib', '/opt/homebrew/opt/opus/lib',
    '/opt/homebrew/opt/libvpx/lib', '/opt/homebrew/opt/svt-av1/lib',
    '/opt/homebrew/opt/dav1d/lib', '/opt/homebrew/opt/mpg123/lib',
    '/opt/homebrew/opt/libvmaf/lib', '/opt/homebrew/opt/xz/lib',
    '/opt/homebrew/opt/freetype/lib', '/opt/homebrew/opt/libass/lib',
    '/opt/homebrew/opt/harfbuzz/lib', '/opt/homebrew/opt/fontconfig/lib',
    '/opt/homebrew/opt/libsoxr/lib', '/opt/homebrew/opt/sdl2/lib',
    '/opt/homebrew/opt/libvorbis/lib', '/opt/homebrew/opt/libogg/lib',
]
SEARCH = [d for d in SEARCH if os.path.isdir(d)]

def otool_deps(f):
    try:
        out = subprocess.run(['otool', '-L', f], capture_output=True, text=True).stdout
    except Exception:
        return []
    lines = out.splitlines()[1:]
    return [l.split()[0] for l in lines if l.strip()]

def is_sys(d):
    return d.startswith('/usr/lib/') or d.startswith('/System/') or d.startswith('/Library/Apple/')

def resolve(d):
    """把一条依赖解析成实体文件绝对路径（realpath）"""
    if d.startswith('@rpath/') or d.startswith('@loader_path/') or d.startswith('@executable_path/'):
        base = os.path.basename(d)
        for s in SEARCH:
            p = os.path.join(s, base)
            if os.path.exists(p):
                return os.path.realpath(p)
        return None
    if os.path.isabs(d):
        return os.path.realpath(d) if os.path.exists(d) else None
    return None

# ---------- 1) 递归收集实体库 ----------
entities = {}   # realpath -> set(被引用的 basename)
def walk(f):
    for d in otool_deps(f):
        if is_sys(d):
            continue
        rp = resolve(d)
        if not rp or not os.path.isfile(rp):
            continue
        base = os.path.basename(d)
        if rp in entities:
            entities[rp].add(base)
            continue
        entities[rp] = {base}
        walk(rp)

for b in SRC_BINS:
    walk(b)

print(f'实体库 {len(entities)} 个')

os.makedirs(LIB, exist_ok=True)
for f in os.listdir(LIB):
    p = os.path.join(LIB, f)
    if os.path.islink(p) or os.path.isfile(p):
        os.remove(p)

# ---------- 2) 复制实体 + 建软链 ----------
canon = {}   # realpath -> 实体文件名
for rp in entities:
    name = os.path.basename(rp)
    canon[rp] = name
    dst = os.path.join(LIB, name)
    shutil.copy2(rp, dst)
    os.chmod(dst, 0o755)

for rp, bases in entities.items():
    for b in bases:
        link = os.path.join(LIB, b)
        if b != canon[rp] and not os.path.exists(link):
            os.symlink(canon[rp], link)

# ---------- 3) 改写 dylib 的 id 与依赖 ----------
def retool(f, is_lib):
    args = []
    if is_lib:
        args += ['-id', '@rpath/' + os.path.basename(f)]
    for d in otool_deps(f):
        if is_sys(d) or d.startswith('@rpath/lib'):
            continue
        rp = resolve(d)
        if not rp or rp not in canon:
            continue
        args += ['-change', d, '@rpath/' + canon[rp]]
    if args:
        subprocess.run(['install_name_tool'] + args + [f], capture_output=True)

for rp in entities:
    retool(os.path.join(LIB, canon[rp]), True)

for b in ['ffmpeg', 'ffprobe']:
    shutil.copy2(os.path.join('/opt/homebrew/bin', b), os.path.join(OUT, b))
    os.chmod(os.path.join(OUT, b), 0o755)
    retool(os.path.join(OUT, b), False)
    subprocess.run(['install_name_tool', '-add_rpath', '@executable_path/lib',
                    os.path.join(OUT, b)], capture_output=True)

# ---------- 4) 重签名（关键：原签名损坏才会被系统 SIGKILL） ----------
for rp in entities:
    p = os.path.join(LIB, canon[rp])
    subprocess.run(['codesign', '--force', '--sign', '-', p], capture_output=True)
for b in ['ffmpeg', 'ffprobe']:
    subprocess.run(['codesign', '--force', '--sign', '-', os.path.join(OUT, b)],
                   capture_output=True)

tot = sum(os.path.getsize(os.path.join(LIB, f)) for f in os.listdir(LIB)
          if not os.path.islink(os.path.join(LIB, f)))
print(f'打包完成 lib={tot/1048576:.0f}MB 目录={OUT}')
