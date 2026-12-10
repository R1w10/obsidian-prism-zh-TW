# Obsidian Prism 非官方繁體中文修改版：安裝／解除安裝
# -TestHome 只供製作者測試：改裝到指定資料夾，不碰真正的捷徑與設定
param([ValidateSet('install','uninstall')][string]$Action = 'install', [string]$TestHome = '', [switch]$NoPause)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$Root   = Split-Path -Parent $PSScriptRoot
$Flag   = '--remote-debugging-port=0'
$UserHome = if ($TestHome) { $TestHome } else { $env:USERPROFILE }
$Plugin = Join-Path $UserHome '.gemini\config\plugins\obsidian-prism'
$DataDir = if ($TestHome) { Join-Path $TestHome 'zhTW-data' } else { Join-Path $env:LOCALAPPDATA 'obsidian-prism-zh-TW' }
$Record = Join-Path $DataDir 'shortcuts.txt'
$Log    = Join-Path $Root '安裝紀錄.txt'
$Utf8   = New-Object Text.UTF8Encoding($false)

function Write-Log([string]$t) { try { [IO.File]::AppendAllText($Log, "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $t`r`n", $Utf8) } catch {} }
function Say([string]$t, [string]$c = 'Gray') { Write-Host $t -ForegroundColor $c; Write-Log $t }
function Stop-Setup([string]$t) { throw (New-Object OperationCanceledException($t)) }

function Get-ShortcutFiles {
  if ($TestHome) { $dirs = @((Join-Path $TestHome 'Desktop')) }
  else {
    $dirs = @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'),
      (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'))
  }
  foreach ($d in $dirs) {
    if ($d -and (Test-Path -LiteralPath $d)) { Get-ChildItem -LiteralPath $d -Recurse -Filter '*.lnk' -File -ErrorAction SilentlyContinue }
  }
}
function Get-AntigravityLinks {
  $sh = New-Object -ComObject WScript.Shell
  foreach ($f in Get-ShortcutFiles) {
    try {
      $l = $sh.CreateShortcut($f.FullName)
      if ($l.TargetPath -and (Split-Path -Leaf $l.TargetPath) -ieq 'Antigravity.exe') { [pscustomobject]@{ Path = $f.FullName; Link = $l } }
    } catch {}
  }
}
function Find-Antigravity {
  $p = Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'
  if (Test-Path -LiteralPath $p) { return $p }
  foreach ($x in Get-AntigravityLinks) { if (Test-Path -LiteralPath $x.Link.TargetPath) { return $x.Link.TargetPath } }
  return $null
}
function Invoke-Runtime([string]$exe, [string[]]$argv, [bool]$asNode) {
  $si = New-Object Diagnostics.ProcessStartInfo
  $si.FileName = $exe
  $si.Arguments = (($argv | ForEach-Object { '"' + $_ + '"' }) -join ' ')
  $si.WorkingDirectory = $Root
  $si.UseShellExecute = $false; $si.CreateNoWindow = $true
  $si.RedirectStandardOutput = $true; $si.RedirectStandardError = $true
  $si.StandardOutputEncoding = $Utf8; $si.StandardErrorEncoding = $Utf8
  if ($asNode) { $si.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1' }
  if ($TestHome) { $si.EnvironmentVariables['USERPROFILE'] = $TestHome }
  $p = [Diagnostics.Process]::Start($si)
  $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit(180000)) { try { $p.Kill() } catch {}; throw '執行超過 3 分鐘沒有完成。' }
  $p.WaitForExit()
  [pscustomobject]@{ Code = $p.ExitCode; Out = $o.Result; Err = $e.Result }
}
function Find-Runtime([string]$ag) {
  $list = @()
  if ($ag) { $list += ,@($ag, $true) }
  $n = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($n) { $list += ,@($n.Source, $false) }
  foreach ($c in $list) {
    try {
      $r = Invoke-Runtime $c[0] @('-p', 'process.versions.node') $c[1]
      if ($r.Code -eq 0 -and $r.Out.Trim() -match '^(\d+)\.' -and [int]$Matches[1] -ge 22) { return [pscustomobject]@{ Exe = $c[0]; AsNode = $c[1] } }
    } catch { Write-Log "執行環境不能用：$($c[0]) $_" }
  }
  return $null
}
function Wait-AntigravityClosed {
  if ($TestHome) { return }
  while (Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue) {
    Say ''
    Say '請先把 Antigravity 完全關閉（記得存好正在做的事）。' 'Yellow'
    Say '如果右下角系統匣還有圖示，請按右鍵結束它。' 'Yellow'
    [void](Read-Host '關好之後按 Enter 繼續（要取消就直接關掉這個視窗）')
    Start-Sleep -Seconds 2
  }
}
function Invoke-Step($rt, [string[]]$argv, [string]$what) {
  $r = Invoke-Runtime $rt.Exe $argv $rt.AsNode
  Write-Log "$what 結束代碼 $($r.Code)`r`n$($r.Out)`r`n$($r.Err)"
  if ($r.Code -ne 0) { throw "$what 失敗（代碼 $($r.Code)）：$($r.Err.Trim())" }
}

function Install-Prism {
  $tool = Join-Path $Root 'tools\install-plugin.cjs'
  if (-not (Test-Path -LiteralPath $tool)) { Stop-Setup '檔案不完整。請先把整個 ZIP 解壓縮，再執行安裝檔。' }
  Say '[1/5] 檢查 Antigravity'
  $ag = Find-Antigravity
  if (-not $ag) { Stop-Setup '找不到 Antigravity。請先安裝 Antigravity，開啟過一次後再來安裝。' }
  $v = (Get-Item -LiteralPath $ag).VersionInfo
  $ver = New-Object Version($v.FileMajorPart, $v.FileMinorPart)
  Say "      找到 Antigravity $ver"
  if ($ver -lt [Version]'2.33') { Stop-Setup "Antigravity 版本太舊（$ver），請更新到 2.33 以上。" }
  if (-not $TestHome -and (Test-Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\ObsidianPrism')) {
    Stop-Setup '電腦裡有用官方 EXE 安裝的原版。請先到 Windows 設定 > 應用程式 解除安裝 Obsidian Prism，再執行這個安裝檔。'
  }
  $rt = Find-Runtime $ag
  if (-not $rt) { Stop-Setup '找不到可用的執行環境。請到 https://nodejs.org 安裝 Node.js 22 以上，再試一次。' }
  Write-Log "執行環境：$($rt.Exe)"

  Say '[2/5] 確認 Antigravity 已關閉'
  Wait-AntigravityClosed
  Say '[3/5] 安裝 Obsidian Prism 繁體中文修改版（約需一分鐘）'
  $a = @($tool, '--install', '--no-daemon')
  if ($TestHome) { $a += '--no-shortcuts' }
  Invoke-Step $rt $a '安裝'
  Say '[4/5] 設定語言為繁體中文'
  Invoke-Step $rt @((Join-Path $Root 'zh-TW\set-language.cjs'), (Join-Path $Plugin 'config.json')) '設定語言'
  $rel = 'vendor\host-i18n\zh-CN.json'
  if ((Get-FileHash -LiteralPath (Join-Path $Plugin $rel)).Hash -ne (Get-FileHash -LiteralPath (Join-Path $Root $rel)).Hash) { throw '安裝後檢查失敗：繁體翻譯檔沒有複製成功。' }

  Say '[5/5] 設定 Antigravity 捷徑'
  [void][IO.Directory]::CreateDirectory($DataDir)
  $links = @(Get-AntigravityLinks); $ok = 0
  foreach ($x in $links) {
    if ($x.Link.Arguments -match '--remote-debugging-port') { $ok++; continue }
    try {
      $x.Link.Arguments = "$($x.Link.Arguments) $Flag".Trim(); $x.Link.Save()
      [IO.File]::AppendAllText($Record, "$($x.Path)`r`n", $Utf8); $ok++
      Write-Log "已修改捷徑 $($x.Path)"
    } catch { Say "      這個捷徑改不了：$($x.Path)" 'Yellow' }
  }
  Say "      可用的捷徑：$ok 個"
  if ($ok -eq 0) {
    $path = if ($TestHome) { Join-Path $TestHome 'Desktop\Antigravity.lnk' } else { Join-Path ([Environment]::GetFolderPath('Desktop')) 'Antigravity 繁體中文.lnk' }
    $l = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
    $l.TargetPath = $ag; $l.Arguments = $Flag; $l.WorkingDirectory = Split-Path -Parent $ag; $l.Save()
    [IO.File]::AppendAllText($Record, "$path`r`n", $Utf8)
    Say '      已在桌面建立新的捷徑。'
  }
  Say ''
  Say '安裝完成！請用桌面或開始功能表的捷徑打開 Antigravity。' 'Green'
  Say '第一次打開要等幾秒，介面才會變成中文。'
}

function Uninstall-Prism {
  $rt = Find-Runtime (Find-Antigravity)
  if (-not $rt) { Stop-Setup '找不到可用的執行環境。請安裝 Node.js 22 以上，再試一次。' }
  Say '[1/3] 確認 Antigravity 已關閉'
  Wait-AntigravityClosed
  Say '[2/3] 移除 Obsidian Prism'
  $a = @((Join-Path $Root 'tools\install-plugin.cjs'), '--uninstall', '--no-cdp')
  if ($TestHome) { $a += '--no-shortcuts' }
  Invoke-Step $rt $a '解除安裝'
  Say '[3/3] 還原捷徑'
  if (Test-Path -LiteralPath $Record) {
    $sh = New-Object -ComObject WScript.Shell
    foreach ($p in ([IO.File]::ReadAllLines($Record, $Utf8) | Where-Object { $_ } | Select-Object -Unique)) {
      if (-not (Test-Path -LiteralPath $p)) { continue }
      try {
        $l = $sh.CreateShortcut($p)
        $l.Arguments = $l.Arguments.Replace($Flag, '').Trim(); $l.Save()
        Write-Log "已還原捷徑 $p"
      } catch { Say "      這個捷徑沒有還原：$p" 'Yellow' }
    }
    Remove-Item -LiteralPath $Record -Force
  }
  Say ''
  Say '已移除。下次打開 Antigravity 就是原本的樣子。' 'Green'
}

$code = 0
Write-Host ''
Write-Host '  Obsidian Prism 非官方繁體中文修改版' -ForegroundColor Cyan
Write-Host '  原作者：RMvdesi（GPL-3.0）　本版與原作者、Google 無關'
Write-Host ''
try {
  if ($Action -eq 'install') { Install-Prism } else { Uninstall-Prism }
} catch [OperationCanceledException] {
  $code = 1; Say ''; Say "無法繼續：$($_.Exception.Message)" 'Yellow'
} catch {
  $code = 1; Say ''; Say "發生錯誤：$($_.Exception.Message)" 'Red'; Write-Log ($_ | Out-String)
  Say "請把這個檔案傳給給你安裝包的人：$Log" 'Yellow'
}
if (-not $NoPause) { Write-Host ''; [void](Read-Host '按 Enter 關閉視窗') }
exit $code
