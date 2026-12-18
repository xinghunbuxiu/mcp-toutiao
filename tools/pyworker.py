#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本地合成 worker：一个二进制承担三个子命令，替代 44MB 的完整 Python 运行时。

    pyworker compose --images a.jpg --lines "..." --out o.mp4   # 图文配乐视频
    pyworker audio   --lines "..." --out mix.wav                # 配音 + 自动配乐
    pyworker noise   --sound pink --out noise.wav               # 助眠白噪音

打包成单文件（PyInstaller --onefile）后，三个脚本与解释器一起压进约 12MB，
用户机器不需要装 Python。开发环境下仍可直接 `python3 video-compose.py ...`。
"""
import os
import runpy
import sys

MODES = {
    'compose': 'video-compose.py',
    'audio': os.path.join('lib', 'audio-build.py'),
    'noise': os.path.join('lib', 'whitenoise.py'),
}


def _base():
    # 单文件模式解压到 _MEIPASS；源码模式就在项目根
    return getattr(sys, '_MEIPASS', os.path.dirname(os.path.abspath(__file__)))


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in MODES:
        sys.stderr.write('用法: pyworker {%s} ...\n' % '|'.join(MODES))
        return 2
    mode = sys.argv.pop(1)
    target = os.path.join(_base(), MODES[mode])
    if not os.path.exists(target):
        sys.stderr.write('缺少脚本：%s\n' % target)
        return 2
    # 冻结后 sys.executable 就是本程序，子脚本再用 sys.executable 调自己即可分发
    sys.argv[0] = target
    runpy.run_path(target, run_name='__main__')
    return 0


if __name__ == '__main__':
    sys.exit(main())
