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
try {
  $wsRes = Invoke-RestMethod -Method GET -Uri "$base/api/workspaces" -Headers $h
  $notesRes = Invoke-RestMethod -Method GET -Uri "$base/api/notes" -Headers $h
} finally {
  try {
    Invoke-RestMethod -Method POST -Uri "$base/api/auth/signout" `
      -Headers $h `
      -ContentType "application/json" `
      -Body '{"scope":"local"}' | Out-Null
  } catch {
    # best-effort session cleanup
  }
}

$mappedWorkspaces = @(
  @($wsRes.workspaces) | ForEach-Object {
    [ordered]@{
      id   = $_.workspace_id
      name = $_.name
      role = $_.role
    }
  }
)

$mappedNotes = @(
  @($notesRes.ownRows) | ForEach-Object {
    [ordered]@{
      id          = $_.id
      userId      = $_.user_id
      title       = if ($null -ne $_.title) { [string]$_.title } else { "" }
      body        = if ($null -ne $_.body) { [string]$_.body } else { "" }
      tags        = @($_.tags)
      isPinned    = [bool]$_.is_pinned
      isArchived  = [bool]$_.is_archived
      lockHash    = $_.lock_hash
      reminderAt  = $_.reminder_at
      folder      = if ($null -ne $_.folder) { [string]$_.folder } else { "" }
      workspaceId = $_.workspace_id
      deletedAt   = $_.deleted_at
      createdAt   = $_.created_at
      updatedAt   = $_.updated_at
      syncStatus  = "synced"
    }
  }
)

$backupDir = Join-Path $env:LOCALAPPDATA "com.tethernotes.app\backups"
if (-not (Test-Path $backupDir)) {
  New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
}

$dateStamp = (Get-Date).ToString("yyyy-MM-dd")
$payload = ([ordered]@{
  app        = "tether-notes"
  version    = 1
  backend    = "cloudflare-d1"
  exportedAt = (Get-Date).ToUniversalTime().ToString("o")
  workspaces = $mappedWorkspaces
  notes      = $mappedNotes
} | ConvertTo-Json -Depth 12)

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
function Write-AtomicUtf8([string]$target, [string]$content) {
  $tmp = "$target.$([System.Diagnostics.Process]::GetCurrentProcess().Id).tmp"
  [System.IO.File]::WriteAllText($tmp, $content, $utf8NoBom)
  Move-Item -Path $tmp -Destination $target -Force
}

$livePath = Join-Path $backupDir "tether-notes-cloud-live.json"
$dailyPath = Join-Path $backupDir "tether-notes-cloud-$dateStamp.json"
Write-AtomicUtf8 $livePath $payload
Write-AtomicUtf8 $dailyPath $payload

Get-ChildItem -Path $backupDir -Filter "tether-notes-cloud-????-??-??.json" -File |
  Sort-Object Name -Descending |
  Select-Object -Skip 14 |
  Remove-Item -Force -ErrorAction SilentlyContinue

Write-Output "Backed up $($mappedNotes.Count) notes & $($mappedWorkspaces.Count) workspaces ->"
Write-Output "  Live:  $livePath"
Write-Output "  Daily: $dailyPath"
