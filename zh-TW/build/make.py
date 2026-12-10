import subprocess, shutil, pathlib, sys, zipfile, time
src = pathlib.Path(sys.argv[1]); here = pathlib.Path(__file__).parent; out = here.parent / 'Obsidian-Prism-繁體中文版'
if out.exists(): shutil.rmtree(out)
g = lambda *a: subprocess.run(['git', '-C', str(src), *a], capture_output=True, check=True).stdout.decode('utf8')
commit = g('rev-parse', 'HEAD').strip(); changed = g('diff', '--name-only', 'HEAD').split('\n')[:-1]
for f in g('ls-files', '-z').split('\0'):
    if not f or f.startswith(('test/', '.github/')): continue
    (out / f).parent.mkdir(parents=True, exist_ok=True); shutil.copyfile(src / f, out / f)
mark = '/* MODIFIED 2026-12-10: unofficial Traditional Chinese (Taiwan) build; see MODIFICATIONS.txt. Original: Obsidian Prism by RMvdesi, GPL-3.0-only. */\n'
for f in changed:
    if f.endswith('.json'): continue
    p = out / f; t = p.read_bytes().decode('utf8'); assert not t.startswith('#!'); p.write_bytes((mark + t).encode('utf8'))
z = out / 'zh-TW'; z.mkdir()
shutil.copyfile(src / '.zh-tw/apply-zh-tw.cjs', z / 'apply-zh-tw.cjs')
shutil.copyfile(here / 'set-language.cjs', z / 'set-language.cjs')
(z / 'setup.ps1').write_bytes(b'\xef\xbb\xbf' + (here / 'setup.ps1').read_text('utf8').replace('\n', '\r\n').encode('utf8'))
for name, act in (('安裝.bat', 'install'), ('解除安裝.bat', 'uninstall')):
    t = f'''@echo off
chcp 65001 >nul
if not exist "%~dp0zh-TW\\setup.ps1" (
  echo 請先把整個 ZIP 解壓縮，再執行這個檔案。
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0zh-TW\\setup.ps1" -Action {act} %*
'''
    (out / name).write_bytes(t.replace('\n', '\r\n').encode('utf8'))
(out / '請先看我.txt').write_bytes(b'\xef\xbb\xbf' + (here / 'readme.txt').read_text('utf8').replace('\n', '\r\n').encode('utf8'))
mod = f'''MODIFICATIONS / 修改說明
Unofficial modified build of Obsidian Prism (https://github.com/RMvdesi/obsidian-prism) by RMvdesi.
License: GPL-3.0-only. Not endorsed by RMvdesi or Google.

Based on commit: {commit} (v1.0.9-beta.6)
Modified: 2026-12-06 to 2026-12-10

Changes 修改內容:
- 將 Antigravity 介面翻譯轉為繁體中文（台灣），調整用語並補上漏翻
- 讓 zh-TW / zh-HK / zh-Hant 系統語言也啟用介面中文化
- 調整 Obsidian Prism 設定面板的繁體中文用語
- 新增安裝.bat、解除安裝.bat、請先看我.txt、zh-TW 資料夾
- 未收錄上游的 test 與 .github 資料夾

Modified files 修改過的檔案:
''' + '\n'.join('- ' + c for c in changed) + '\n\nzh-TW/apply-zh-tw.cjs 是產生上述修改的腳本，供參考；需要上游的 git 儲存庫與 opencc-js。\n'
(out / 'MODIFICATIONS.txt').write_bytes(b'\xef\xbb\xbf' + mod.replace('\n', '\r\n').encode('utf8'))
zp = here.parent / 'Obsidian-Prism-繁體中文版.zip'
if zp.exists(): zp.unlink()
with zipfile.ZipFile(zp, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for p in sorted(out.rglob('*')):
        if p.is_file(): zf.write(p, p.relative_to(out.parent).as_posix())
print(len(changed), 'changed;', sum(1 for p in out.rglob('*') if p.is_file()), 'files;', round(zp.stat().st_size / 1e6, 1), 'MB')
print('max path', max(len(str(p.relative_to(out.parent))) for p in out.rglob('*')))
