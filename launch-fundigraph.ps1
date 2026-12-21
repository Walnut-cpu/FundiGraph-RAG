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
  # Start the local Neo4j knowledge graph first when port 7687 is not listening yet.
  $neo4jRunning = $false
  try {
    $tcp = New-Object System.Net.Sockets.TcpClient
    $tcp.Connect("127.0.0.1", 7687)
    $neo4jRunning = $tcp.Connected
    $tcp.Close()
  } catch {
    $neo4jRunning = $false
  }
  if (-not $neo4jRunning) {
    $neo4jLauncher = Get-ChildItem -LiteralPath $appDir -Filter "*Neo4j*.bat" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($neo4jLauncher) {
      Start-Process -FilePath "cmd.exe" -ArgumentList "/c `"`"$($neo4jLauncher.FullName)`"`"" -WindowStyle Hidden | Out-Null
      for ($attempt = 0; $attempt -lt 45; $attempt++) {
        Start-Sleep -Seconds 1
        try {
          $probe = New-Object System.Net.Sockets.TcpClient
          $probe.Connect("127.0.0.1", 7687)
          if ($probe.Connected) {
            $probe.Close()
            break
          }
        } catch {
        }
      }
    }
  }

  if (-not (Test-FundiGraphReady)) {
    $node = $null
    $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($nodeCommand) {
      $node = $nodeCommand.Source
    }

    $nodeCandidates = @(
      $node,
      (Join-Path $env:ProgramFiles "nodejs\node.exe"),
      (Join-Path $env:LOCALAPPDATA "Programs\node\node.exe")
    ) | Where-Object { $_ -and (Test-Path $_) }
    $nodeCandidates = @($nodeCandidates)

    if (-not $nodeCandidates) {
      throw "Node.js was not found. Install Node.js, then double-click this file again."
    }

    Start-Process `
      -FilePath $nodeCandidates[0] `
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
    Set-Content -LiteralPath (Join-Path $appDir "browser-open-error.log") -Value $_.Exception.Message -Encoding UTF8
  }
} catch {
  $details = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')`r`n$($_.Exception.Message)"
  Set-Content -LiteralPath $errorFile -Value $details -Encoding UTF8
  Start-Process notepad.exe $errorFile | Out-Null
  exit 1
}
