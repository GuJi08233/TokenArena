$ErrorActionPreference = "Stop"

Set-Location $PSScriptRoot

function New-TokenArenaSecret {
  $secretBytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()

  try {
    $rng.GetBytes($secretBytes)
  } finally {
    if ($null -ne $rng) {
      $rng.Dispose()
    }
  }

  return [Convert]::ToBase64String($secretBytes)
}

function New-TokenArenaDatabasePassword {
  $passwordBytes = New-Object byte[] 24
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()

  try {
    $rng.GetBytes($passwordBytes)
  } finally {
    if ($null -ne $rng) {
      $rng.Dispose()
    }
  }

  # Hex keeps the password safe inside DATABASE_URL without escaping.
  return ($passwordBytes | ForEach-Object { $_.ToString("x2") }) -join ""
}

function Protect-TokenArenaEnvFile {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path
  )

  $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl = New-Object System.Security.AccessControl.FileSecurity
  $acl.SetAccessRuleProtection($true, $false)
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
    $identity,
    [System.Security.AccessControl.FileSystemRights]::FullControl,
    [System.Security.AccessControl.AccessControlType]::Allow
  )
  $acl.SetAccessRule($rule)
  Set-Acl -Path $Path -AclObject $acl
}

function Write-TokenArenaEnvFile {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path,
    [Parameter(Mandatory = $true)]
    [string]$Content
  )

  $tmpPath = "$Path.tmp.$([Guid]::NewGuid().ToString('N'))"
  try {
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($tmpPath, $Content, $utf8NoBom)
    Protect-TokenArenaEnvFile -Path $tmpPath
    Move-Item -Path $tmpPath -Destination $Path -Force
    Protect-TokenArenaEnvFile -Path $Path
  } finally {
    if (Test-Path $tmpPath) {
      Remove-Item -Path $tmpPath -Force -ErrorAction SilentlyContinue
    }
  }
}

Write-Host "tokenarena Quick Start"
Write-Host ""

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  throw "Docker is not installed. Please install Docker first."
}

docker compose version | Out-Null
if ($LASTEXITCODE -ne 0) {
  throw "Docker Compose is not available. Please install Docker Compose."
}

$envPath = Join-Path $PSScriptRoot ".env"
$envExamplePath = Join-Path $PSScriptRoot ".env.example"
$createdEnvFile = $false

if (-not (Test-Path $envPath)) {
  Write-Host "Creating .env file from .env.example..."
  $content = Get-Content $envExamplePath -Raw
  $createdEnvFile = $true
} else {
  Protect-TokenArenaEnvFile -Path $envPath
  $content = Get-Content $envPath -Raw
}

$modified = $createdEnvFile

if ($content.Contains("your-secret-key-here")) {
  $secret = New-TokenArenaSecret
  $content = $content.Replace("your-secret-key-here", $secret)
  $modified = $true
  Write-Host "Generated BETTER_AUTH_SECRET"
}

if ($createdEnvFile -and [regex]::IsMatch($content, "(?m)^POSTGRES_PASSWORD=postgres(?=\r?$)")) {
  $dbPassword = New-TokenArenaDatabasePassword
  $content = [regex]::Replace($content, "(?m)^POSTGRES_PASSWORD=postgres(?=\r?$)", "POSTGRES_PASSWORD=$dbPassword")
  $content = $content.Replace("postgresql://postgres:postgres@", "postgresql://postgres:$dbPassword@")
  $modified = $true

  Write-Host "Generated POSTGRES_PASSWORD (also written into DATABASE_URL for token_arena)"
  Write-Host "Reusing an existing database volume? Set both back to its password."
}

if ($modified) {
  Write-TokenArenaEnvFile -Path $envPath -Content $content
  Write-Host ""
}

if ($createdEnvFile) {
  Write-Host "Please edit .env to configure:"
  Write-Host "  - BETTER_AUTH_URL: Your public URL (default: http://localhost:3000)"
  Write-Host "  - DATABASE_URL: Your database connection (for docker compose use host: db, db: token_arena)"
  Write-Host "  - AUTH_MODE: self-hosted or production"
  Write-Host "  - OAuth provider credentials (only if AUTH_MODE=production)"
  Write-Host ""
}

Write-Host "Starting services with Docker Compose..."
docker compose up -d
if ($LASTEXITCODE -ne 0) {
  throw "docker compose up -d failed with exit code $LASTEXITCODE."
}

Write-Host ""
Write-Host "Waiting for services to be ready..."
Start-Sleep -Seconds 5

$requestParams = @{
  Uri = "http://127.0.0.1:3000"
  TimeoutSec = 5
}

if ($PSVersionTable.PSVersion.Major -lt 6) {
  $requestParams.UseBasicParsing = $true
}

for ($i = 1; $i -le 30; $i++) {
  try {
    Invoke-WebRequest @requestParams | Out-Null
    Write-Host "Web service is ready!"
    break
  } catch {
    if ($i -eq 30) {
      Write-Host "Web service might still be starting. Check logs: docker compose logs web"
    }
    Start-Sleep -Seconds 2
  }
}

Write-Host ""
Write-Host "Setup complete!"
Write-Host ""
Write-Host "Open your browser: http://localhost:3000"
Write-Host ""
Write-Host "Useful commands:"
Write-Host "  View logs:    docker compose logs -f"
Write-Host "  Stop:         docker compose down"
Write-Host "  Update:       docker compose pull && docker compose up -d"
