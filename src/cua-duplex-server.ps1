param(
  [Parameter(Mandatory=$true)][int]$Port,
  [string]$Token = '',
  [Parameter(Mandatory=$true)][long]$Hwnd,
  [int]$Fps = 20,
  [int]$StableMs = 120,
  [double]$Threshold = 0.8,
  [string]$Region = '',
  [Parameter(Mandatory=$true)][string]$FramesDir
)
$ErrorActionPreference = 'Stop'
try {
  Add-Type -Path (Join-Path $PSScriptRoot 'duplex-server.cs') -ReferencedAssemblies 'System.Drawing.dll','System.Windows.Forms.dll' | Out-Null
  $srv = New-Object DshDuplex.Server($Port, $Token, $Hwnd, $Fps, $StableMs, $Threshold, $Region, $FramesDir)
  $srv.Run()
} catch {
  [Console]::Error.WriteLine($_.Exception.ToString())
  exit 1
}
