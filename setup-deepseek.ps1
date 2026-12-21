$ErrorActionPreference = "Stop"

$configDirectory = Join-Path $env:APPDATA "FundiGraph"
$configFile = Join-Path $configDirectory "llm-config.json"
$defaultBaseUrl = "https://api.deepseek.com"

New-Item -ItemType Directory -Path $configDirectory -Force | Out-Null

$baseUrl = Read-Host "Enter DeepSeek Base URL (press Enter for $defaultBaseUrl)"
if ([string]::IsNullOrWhiteSpace($baseUrl)) {
  $baseUrl = $defaultBaseUrl
}
$baseUrl = $baseUrl.Trim().TrimEnd("/")

$secureKey = Read-Host "Enter DeepSeek API Key (input is hidden)" -AsSecureString
$keyPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
try {
  $apiKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($keyPointer)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($keyPointer)
}

if ([string]::IsNullOrWhiteSpace($apiKey)) {
  throw "DeepSeek API Key cannot be empty."
}

$config = @{
  provider = "deepseek"
  baseUrl = $baseUrl
  apiKey = $apiKey
} | ConvertTo-Json

$utf8WithoutBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($configFile, $config, $utf8WithoutBom)

Write-Host ""
Write-Host "DeepSeek configuration saved to this computer:"
Write-Host $configFile
Write-Host "Restart FundiGraph, then refresh the page."
