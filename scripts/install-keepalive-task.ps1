# 安装 BOSS 自动化计划任务（Windows）
#   1) BOSS-Hire-KeepAlive  每 15 分钟检测并拉起 CDP 53470 Chrome
#   2) BOSS-Hire-AutoReply  每 1 小时自动回复未读消息（去重+跳过词+限速+熔断）
# 用法：右键「使用 PowerShell 运行」，或
#   powershell -ExecutionPolicy Bypass -File scripts/install-keepalive-task.ps1
$ErrorActionPreference = 'Stop'
$node = (Get-Command node).Source
if (-not $node) { throw '未找到 node，请确保在 PATH 中' }
$workDir = Split-Path $PSScriptRoot -Parent
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

function Install-Task($name, $scriptName, $interval, $startIn, $timeoutMin, $desc) {
  $existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  if ($existing) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
  $script = Join-Path $PSScriptRoot $scriptName
  if (-not (Test-Path $script)) { throw "脚本不存在：$script" }
  $action = New-ScheduledTaskAction -Execute $node -Argument "`"$script`"" -WorkingDirectory $workDir
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes($startIn) -RepetitionInterval $interval -RepetitionDuration (New-TimeSpan -Days 3650)
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes $timeoutMin) -MultipleInstances IgnoreNew -StartWhenAvailable
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description $desc | Out-Null
  $next = (Get-ScheduledTaskInfo -TaskName $name).NextRunTime
  Write-Host "已注册 $name（每 $($interval.ToString())），下次运行：$next"
}

Install-Task 'BOSS-Hire-KeepAlive' 'daemon-check.mjs' (New-TimeSpan -Minutes 15) 5 5 'BOSS直聘自动化：每15分钟检测并保活 CDP 53470 Chrome'
Install-Task 'BOSS-Hire-AutoReply' 'auto-reply-hourly.mjs' (New-TimeSpan -Hours 1) 10 20 'BOSS直聘自动化：每小时自动回复未读消息（去重+跳过词+限速+熔断）'
