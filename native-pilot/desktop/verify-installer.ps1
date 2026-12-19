# Fixture-only Windows hosted runner test. Never used for a production installer.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') {
  throw 'The fixture installer test only runs on a disposable GitHub-hosted Windows runner.'
}
function Check-Exit($Name) {
  if ($LASTEXITCODE -ne 0) { throw "$Name failed with exit code $LASTEXITCODE" }
}
rustup toolchain install stable --profile minimal
Check-Exit 'Rust setup'
npm exec --yes --package=@tauri-apps/cli@2.9.6 -- tauri icon brand.svg
Check-Exit 'Fixture icons'
npm exec --yes --package=@tauri-apps/cli@2.9.6 -- tauri build --bundles nsis
Check-Exit 'Fixture installer build'
$bundles = @(Get-ChildItem 'src-tauri/target/release/bundle/nsis/*.exe' -File)
if ($bundles.Count -ne 1) { throw 'Expected exactly one fixture installer.' }
$target = Join-Path $env:LOCALAPPDATA 'VerdantPilotFixtureInstall'
if (Test-Path -LiteralPath $target) { throw 'Fixture install target already exists; refusing to replace it.' }
if ($target -match '\s') { throw 'Fixture install target contains spaces; cannot safely pass an NSIS target.' }
$installer = Start-Process -FilePath $bundles[0].FullName -ArgumentList @('/S', "/D=$target") -Wait -PassThru
if ($installer.ExitCode -ne 0) { throw "Fixture installer exited with code $($installer.ExitCode)." }
$exe = Join-Path $target 'verdant-cloud-pilot.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Installed fixture executable was not found.' }
Write-Output '::notice title=Verdant Windows test::Fixture installer completed on the disposable runner'
$app = Start-Process -FilePath $exe -PassThru
try {
  $end = (Get-Date).AddSeconds(45)
  do {
    Start-Sleep -Milliseconds 500
    $app.Refresh()
    if ($app.HasExited) { throw 'Installed fixture app exited before displaying its window.' }
    if ($app.MainWindowTitle -eq 'Verdant POS Cloud Pilot') { break }
  } while ((Get-Date) -lt $end)
  if ($app.MainWindowTitle -ne 'Verdant POS Cloud Pilot') { throw 'Installed fixture app window was not found.' }
  Write-Output '::notice title=Verdant Windows test::Installed fixture app opened a window'
} finally {
  if (-not $app.HasExited) { $app.Kill(); $app.WaitForExit() }
}
