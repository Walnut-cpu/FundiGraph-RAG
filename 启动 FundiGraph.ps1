$ErrorActionPreference = "Stop"
$appDir = $PSScriptRoot
$healthUrl = "http://127.0.0.1:4173/api/health"
$errorFile = Join-Path $appDir "launch-error.log"

function Test-FundiGraphReady {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 $healthUrl
    return $response.StatusCode -eq 200
  } catch {
    return $false
  }
}

try {
  if (-not (Test-FundiGraphReady)) {
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    Start-Process `
      -FilePath $node `
      -ArgumentList "server.mjs" `
      -WorkingDirectory $appDir `
      -WindowStyle Hidden `
      -RedirectStandardOutput (Join-Path $appDir "server.log") `
      -RedirectStandardError (Join-Path $appDir "server-error.log") | Out-Null
  }

  $ready = $false
  for ($attempt = 0; $attempt -lt 15; $attempt++) {
    Start-Sleep -Seconds 1
    if (Test-FundiGraphReady) {
      $ready = $true
      break
    }
  }

  if (-not $ready) {
    throw "FundiGraph did not start within 15 seconds. Check server-error.log."
  }

  Remove-Item -LiteralPath $errorFile -Force -ErrorAction SilentlyContinue
  try {
    Start-Process -FilePath "explorer.exe" -ArgumentList "http://127.0.0.1:4173" -ErrorAction Stop | Out-Null
  } catch {
    $browserNote = Join-Path $appDir "browser-open-error.log"
    Set-Content -LiteralPath $browserNote -Value $_.Exception.Message -Encoding UTF8
  }
} catch {
  $details = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')`r`n$($_.Exception.Message)"
  Set-Content -LiteralPath $errorFile -Value $details -Encoding UTF8
  Start-Process notepad.exe $errorFile | Out-Null
  exit 1
}
