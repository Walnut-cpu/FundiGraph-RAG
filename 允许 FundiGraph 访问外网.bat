@echo off
setlocal
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS%" set "PS=powershell.exe"

"%PS%" -NoLogo -NoProfile -ExecutionPolicy Bypass -Command ^
  "$node = (Get-Command node.exe -ErrorAction Stop).Source; " ^
  "New-NetFirewallRule -DisplayName 'FundiGraph Node HTTPS' -Direction Outbound -Action Allow -Program $node -Protocol TCP -RemotePort 443 -Profile Any -ErrorAction SilentlyContinue | Out-Null; " ^
  "Write-Host ('Allowed outbound HTTPS for: ' + $node)"

if errorlevel 1 (
  echo.
  echo Failed. Right-click this file and choose "Run as administrator".
)
pause
