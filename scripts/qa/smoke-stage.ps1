#Requires -Version 5.1
<#
.SYNOPSIS
  环境冒烟巡检：beta / prod 都只读，不发起任何写操作。
.DESCRIPTION
  账号与 URL 从 local/stage.env.ps1 读取（模板 scripts/stage.env.example.ps1）。
  断言逐项 PASS/FAIL，任一 FAIL 退出码非 0。
.PARAMETER Env
  beta | prod
.PARAMETER DryRun
  只打印配置摘要与执行计划，不发起请求（脚本自检用）。
.EXAMPLE
  ./scripts/qa/smoke-stage.ps1 -Env beta -DryRun
#>
param(
  [ValidateSet('beta', 'prod')][string]$Env = 'beta',
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$Repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$StageCfg = Join-Path $Repo 'local/stage.env.ps1'
if (-not (Test-Path $StageCfg)) { Write-Host ('缺少配置: ' + $StageCfg) -ForegroundColor Red; exit 1 }
. $StageCfg
if (-not $StageEnv.ContainsKey($Env)) { Write-Host ("配置中无环境 '" + $Env + "'") -ForegroundColor Red; exit 1 }
$C = $StageEnv[$Env]
if ([string]::IsNullOrEmpty($C.ApiBase)) { Write-Host '配置不完整' -ForegroundColor Red; exit 1 }

Write-Host ('== 冒烟巡检: ' + $Env + ' ==') -ForegroundColor Green
Write-Host ('   API:   ' + $C.ApiBase)
Write-Host ('   账号:  ' + $C.User + '（prod=只读金丝雀 / beta=内测账号）')
if ($DryRun) {
  $plan = '仅打印计划：health → login → /users/me → /points/rules（无写操作）'
  Write-Host ('[DryRun] ' + $plan)
  exit 0
}

$fail = 0
function Check([string]$Name, [bool]$Ok, [string]$Detail = '') {
  if ($Ok) { Write-Host ('PASS  ' + $Name) -ForegroundColor Green }
  else { Write-Host ('FAIL  ' + $Name + '  ' + $Detail) -ForegroundColor Red; $script:fail++ }
}

try {
  $h = Invoke-RestMethod -TimeoutSec 25 -Uri $C.Health
  Check 'health' ($null -ne $h)
} catch { Check 'health' $false $_.Exception.Message }

$token = $null
try {
  $body = @{ username = $C.User; password = $C.Pass } | ConvertTo-Json
  $lg = Invoke-RestMethod -Method Post -TimeoutSec 25 -Uri ($C.ApiBase + '/auth/login') -ContentType 'application/json' -Body $body
  $token = $lg.token
  Check 'login' (-not [string]::IsNullOrEmpty($token))
} catch { Check 'login' $false $_.Exception.Message }

if (-not [string]::IsNullOrEmpty($token)) {
  $auth = @{ Authorization = 'Bearer ' + $token }
  try { $me = Invoke-RestMethod -TimeoutSec 25 -Uri ($C.ApiBase + '/users/me') -Headers $auth; Check '/users/me' ($null -ne $me) }
  catch { Check '/users/me' $false $_.Exception.Message }
  try { $rules = Invoke-RestMethod -TimeoutSec 25 -Uri ($C.ApiBase + '/points/rules') -Headers $auth; Check '/points/rules' ($null -ne $rules.earn) }
  catch { Check '/points/rules' $false $_.Exception.Message }
  Write-Host 'note: smoke 脚本只读巡检，不发起任何写操作' -ForegroundColor DarkGray
}

Write-Host ''
if ($fail -gt 0) { Write-Host ('冒烟未通过，失败项: ' + $fail) -ForegroundColor Red; exit 1 }
Write-Host '冒烟全部通过' -ForegroundColor Green