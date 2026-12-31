$binDir = Split-Path -Parent $MyInvocation.MyCommand.Path

$cli = Join-Path $binDir "..\cli\downy.js"
if (-not (Test-Path -LiteralPath $cli -PathType Leaf)) {
  $cli = Join-Path $binDir "..\src\cli\downy.js"
}
if (-not (Test-Path -LiteralPath $cli -PathType Leaf)) {
  [Console]::Error.WriteLine("downy: could not find CLI entrypoint")
  exit 1
}
$cli = [System.IO.Path]::GetFullPath($cli)

$nodeCmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($nodeCmd) {
  # A PowerShell without this variable (5.1, 7.0, 7.1) passes arguments the old way too.
  if (-not (Test-Path variable:PSNativeCommandArgumentPassing) -or $PSNativeCommandArgumentPassing -eq 'Legacy') {
    $nodeArgs = @($args | ForEach-Object {
      $s = [string]$_
      if ($s -eq "") {
        '""'
      } else {
        $s = [regex]::Replace($s, '(\\*)"', '$1$1\"')
        # PowerShell 6 and later double a trailing backslash themselves.
        if ($s -match '\s' -and $PSVersionTable.PSVersion.Major -lt 6) {
          $s = [regex]::Replace($s, '(\\*)$', '$1$1')
        }
        $s
      }
    })
  } else {
    $nodeArgs = $args
  }
  & $nodeCmd.Source $cli @nodeArgs
  exit $LASTEXITCODE
}

$appExe = Join-Path $binDir "..\..\Downy.exe"
if (-not (Test-Path -LiteralPath $appExe -PathType Leaf)) {
  $appExe = Join-Path $binDir "..\node_modules\electron\dist\electron.exe"
}
if (-not (Test-Path -LiteralPath $appExe -PathType Leaf)) {
  [Console]::Error.WriteLine("downy: could not find Node.js or Downy executable")
  exit 1
}
$appExe = [System.IO.Path]::GetFullPath($appExe)

function Quote-Win32Arg([string]$arg) {
  '"' + ($arg -replace '(\\*)"', '$1$1\"' -replace '(\\*)\z', '$1$1') + '"'
}

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $appExe
$psi.Arguments = (@($cli) + $args | ForEach-Object { Quote-Win32Arg $_ }) -join ' '
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.CreateNoWindow = $true
$psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
$psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
$psi.Environment["ELECTRON_RUN_AS_NODE"] = "1"

$proc = New-Object System.Diagnostics.Process
$proc.StartInfo = $psi
try {
  [void]$proc.Start()
  $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
  $stderrTask = $proc.StandardError.ReadToEndAsync()
  $proc.WaitForExit()
  $outText = $stdoutTask.GetAwaiter().GetResult()
  $errText = $stderrTask.GetAwaiter().GetResult()
  if ($outText.Length -gt 0) { Write-Output ($outText -replace "\r?\n$", "" -split "\r?\n") }
  if ($errText.Length -gt 0) { [Console]::Error.Write($errText) }
  $exitCode = $proc.ExitCode
} finally {
  $proc.Dispose()
}
exit $exitCode
