# start-nerve.ps1 - brings up the whole Iron Operative Nerve Center stack
# Run: powershell -ExecutionPolicy Bypass -File D:\ContractorSetup\agent-builder\scripts\start-nerve.ps1
# To stop Paperclip cleanly, press Ctrl+C in its window (don't close it with the X).

$ErrorActionPreference = "Stop"
$Repo     = "D:\ContractorSetup\agent-builder"
$Langfuse = "D:\IronNerve\langfuse"

# With ErrorActionPreference=Stop, PowerShell 5.1 turns docker's stderr into a terminating
# NativeCommandError when Docker is down, so check it with a local Continue preference.
function Test-DockerEngine {
    $ErrorActionPreference = "Continue"
    try { docker info *> $null; return ($LASTEXITCODE -eq 0) } catch { return $false }
}

Write-Host "`n[1/3] Checking Docker..." -ForegroundColor Cyan
if (-not (Test-DockerEngine)) {
    Write-Host "Docker isn't running. Starting Docker Desktop (waiting up to 2 minutes)..." -ForegroundColor Yellow
    Start-Process "C:\Program Files\Docker\Docker\Docker Desktop.exe"
    $deadline = (Get-Date).AddMinutes(2)
    while (-not (Test-DockerEngine)) {
        if ((Get-Date) -gt $deadline) { throw "Docker engine still not ready after 2 minutes. Open Docker Desktop and check it, then rerun." }
        Start-Sleep 5
    }
}
Write-Host "  Docker engine is ready." -ForegroundColor Green

Write-Host "[2/3] Langfuse (observability) -> http://localhost:3002" -ForegroundColor Cyan
Push-Location $Langfuse
docker compose up -d
Pop-Location

# Clear any stale Paperclip database left behind when its window was closed instead of Ctrl+C.
# Only runs when Paperclip is NOT already up, so it never touches a working instance.
if (-not (Get-NetTCPConnection -LocalPort 3100 -State Listen -ErrorAction SilentlyContinue)) {
    Get-CimInstance Win32_Process -Filter "Name='postgres.exe'" |
        Where-Object { $_.CommandLine -like "*embedded-postgres*" } |
        ForEach-Object {
            Write-Host "  Clearing stale Paperclip database (PID $($_.ProcessId))" -ForegroundColor Yellow
            Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
        }
}

Write-Host "[3/3] Paperclip -> http://localhost:3100  +  Iron Operative -> http://localhost:3000" -ForegroundColor Cyan
# Paperclip's http adapter refuses localhost endpoints unless allowlisted; this lets it call our heartbeat route.
Start-Process powershell -ArgumentList "-NoExit", "-Command", "`$host.UI.RawUI.WindowTitle='Paperclip'; `$env:PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST='http://localhost:3000'; npx paperclipai run"
Start-Process powershell -ArgumentList "-NoExit", "-Command", "`$host.UI.RawUI.WindowTitle='Iron Operative'; cd '$Repo'; npm run dev"

Start-Sleep 15
Start-Process "http://localhost:3100"
Start-Process "http://localhost:3002"

# n8n isn't needed until Phase 3; keep it stopped (its data stays in the n8n_data volume).
$ErrorActionPreference = "Continue"
if (docker ps --filter "name=^n8n$" --format "{{.Names}}") {
    docker stop -t 30 n8n | Out-Null
    Write-Host "Stopped n8n (not needed until Phase 3)." -ForegroundColor DarkGray
}
Write-Host "`nNerve Center is up." -ForegroundColor Green
