# Maly mistni server: prohlizec pusti aplikaci ke grafice jen z adresy localhost nebo https.
param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'web'))
$types = @{ '.html' = 'text/html; charset=utf-8'; '.js' = 'text/javascript'; '.mjs' = 'text/javascript'; '.css' = 'text/css'
  '.json' = 'application/json'; '.webmanifest' = 'application/manifest+json'; '.png' = 'image/png'; '.wasm' = 'application/wasm' }
$address = 'http://localhost:8765/'
$listener = New-Object Net.HttpListener
$listener.Prefixes.Add($address)
try { $listener.Start() } catch {
  # Server uz nejspis bezi v jinem okne.
  if (-not $NoBrowser) { Start-Process $address }
  exit 0
}
Write-Host "Fotodilna bezi na $address"
Write-Host 'Toto okno nechte otevrene. Aplikaci ukoncite jeho zavrenim.'
if (-not $NoBrowser) { Start-Process $address }
while ($listener.IsListening) {
  $context = $listener.GetContext()
  $response = $context.Response
  try {
    $relative = [Uri]::UnescapeDataString($context.Request.Url.AbsolutePath).TrimStart('/')
    if (-not $relative) { $relative = 'index.html' }
    $path = [IO.Path]::GetFullPath((Join-Path $root $relative))
    if ($path.StartsWith($root + [IO.Path]::DirectorySeparatorChar) -and [IO.File]::Exists($path)) {
      $type = $types[[IO.Path]::GetExtension($path).ToLowerInvariant()]
      if (-not $type) { $type = 'application/octet-stream' }
      $response.ContentType = $type
      $response.Headers.Add('Cache-Control', 'no-cache')
      $file = [IO.File]::OpenRead($path)
      try {
        $response.ContentLength64 = $file.Length
        $file.CopyTo($response.OutputStream)
      } finally { $file.Dispose() }
    } else { $response.StatusCode = 404 }
  } catch { Write-Host "Chyba: $($_.Exception.Message)" }
  finally { try { $response.Close() } catch { } }
}
