$ErrorActionPreference = "Continue"
$Host.UI.RawUI.WindowTitle = "ProofShift 6.5h Night Shift - DO NOT CLOSE"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$projectRoot = Split-Path -Parent $scriptDir
Set-Location $projectRoot

$maxRestarts = 5
$restarts = 0
$completedCleanly = $false

Write-Host "Starting ProofShift 6.5-hour unattended run in $projectRoot"

while ($true) {
  & npm.cmd start -- --duration-hours=6.5 --local-coverage-fallback
  $exitCode = $LASTEXITCODE

  if ($exitCode -eq 0) {
    $completedCleanly = $true
    break
  }

  $restarts += 1
  if ($restarts -gt $maxRestarts) {
    Write-Host "ProofShift exited with code $exitCode and reached max auto-restarts ($maxRestarts). Stopping."
    break
  }

  Write-Host "ProofShift exited with code $exitCode. Waiting 15s before auto-restart $restarts/$maxRestarts (checkpoint resume)..."
  Start-Sleep -Seconds 15
}

if ($completedCleanly) {
  & npm.cmd run verify-log
  if ($LASTEXITCODE -eq 0) {
    $emDash = [char]0x2014
    Write-Host "NIGHT SHIFT COMPLETE $emDash READY FOR MORNING REVIEW"
  } else {
    Write-Host "NIGHT SHIFT COMPLETED BUT AUDIT LOG VERIFICATION FAILED (exit $LASTEXITCODE)"
  }
}
