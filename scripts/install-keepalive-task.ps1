# 安装 BOSS 保活计划任务（Windows，每 15 分钟检测并拉起 CDP 53470 Chrome）
# 用法：右键「使用 PowerShell 运行」，或
#   powershell -ExecutionPolicy Bypass -File scripts/install-keepalive-task.ps1
$ErrorActionPreference = 'Stop'
$taskName = 'BOSS-Hire-KeepAlive'
$node = (Get-Command node).Source
if (-not $node) { throw '未找到 node，请确保在 PATH 中' }
$script = Join-Path $PSScriptRoot 'daemon-check.mjs'
$workDir = Split-Path $PSScriptRoot -Parent

$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false }

$action = New-ScheduledTaskAction -Execute $node -Argument "`"$script`"" -WorkingDirectory $workDir
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 15) -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'BOSS直聘自动化：每15分钟检测并保活 CDP 53470 Chrome' | Out-Null
Write-Host "已注册计划任务 $taskName（每15分钟），下次运行：$((Get-ScheduledTaskInfo -TaskName $taskName).NextRunTime)"
