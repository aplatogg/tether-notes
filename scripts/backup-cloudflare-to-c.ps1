# scripts/backup-cloudflare-to-c.ps1
# Backup Tether Notes (workspaces + personal + workspace notes) from Cloudflare Worker -> C:\Users\<User>\AppData\Local\com.tethernotes.app\backups\
param(
  [Parameter(Mandatory = $true)][string]$Email,
  [Parameter(Mandatory = $true)][string]$Password,
  [string]$ApiUrl = "https://tether-api.halfeast-mail-d868ddc3.workers.dev"
)

$ErrorActionPreference = "Stop"
$base = $ApiUrl.TrimEnd("/")

$authRes = Invoke-RestMethod -Method POST -Uri "$base/api/auth/signin" `
  -ContentType "application/json" `
  -Body (@{ email = $Email; password = $Password } | ConvertTo-Json)

$token = $authRes.session.access_token
if (-not $token) {
  throw "Cloudflare login did not return an access_token."
}

$h = @{ Authorization = "Bearer $token" }
$wsRes = Invoke-RestMethod -Method GET -Uri "$base/api/workspaces" -Headers $h
$notesRes = Invoke-RestMethod -Method GET -Uri "$base/api/notes" -Headers $h

$backupDir = Join-Path $env:LOCALAPPDATA "com.tethernotes.app\backups"
if (-not (Test-Path $backupDir)) {
  New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
}

$dateStamp = (Get-Date).ToString("yyyy-MM-dd")
$payload = @{
  app        = "Tether Notes"
  backend    = "cloudflare-d1"
  exportedAt = (Get-Date).ToUniversalTime().ToString("o")
  workspaces = @($wsRes.workspaces)
  notes      = @($notesRes.ownRows)
} | ConvertTo-Json -Depth 12

$livePath = Join-Path $backupDir "tether-notes-live.json"
$dailyPath = Join-Path $backupDir "tether-notes-$dateStamp.json"
Set-Content -Path $livePath -Value $payload -Encoding UTF8
Set-Content -Path $dailyPath -Value $payload -Encoding UTF8

Write-Output "Backed up $(@($notesRes.ownRows).Count) notes & $(@($wsRes.workspaces).Count) workspaces ->"
Write-Output "  Live:  $livePath"
Write-Output "  Daily: $dailyPath"
