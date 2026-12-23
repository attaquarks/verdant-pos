# UI Automation for the disposable Windows recovery test only. No debugger,
# global desktop search, clipboard, or access to a real account.
param([int]$FixturePid,[ValidateSet('wait','absent','press','fill')][string]$Action,
      [ValidateSet('any','button','edit')][string]$Kind,[string]$Name,[int]$TimeoutMs,[string]$InputValue)
$ErrorActionPreference='Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:GITHUB_REPOSITORY -ne 'attaquarks/verdant-pos' -or
    $env:GITHUB_REF -ne 'refs/heads/pilot/native-cloud-20261212') { exit 3 }
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$typeByKind=@{button=[Windows.Automation.ControlType]::Button;edit=[Windows.Automation.ControlType]::Edit}
$nameCondition=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$Name)
$condition=$nameCondition
if ($Kind -ne 'any') {
    $typeCondition=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$typeByKind[$Kind])
    $condition=[Windows.Automation.AndCondition]::new($nameCondition,$typeCondition)
}
function Find-FixtureControl {
    $proc=Get-Process -Id $FixturePid -ErrorAction Stop
    if ($proc.ProcessName -ne 'verdant-pos-desktop-test') { throw 'Unexpected process' }
    if ($proc.MainWindowHandle -eq [IntPtr]::Zero -or $proc.MainWindowTitle -ne 'Verdant POS Test') { return @() }
    $window=[Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
    return $window.FindAll([Windows.Automation.TreeScope]::Descendants,$condition)
}
try {
    $clock=[Diagnostics.Stopwatch]::StartNew()
    do {
        $matches=@(Find-FixtureControl)
        if ($Action -eq 'absent') {
            if ($matches.Count -eq 0) { exit 0 }
        } elseif ($matches.Count -gt 0) {
            if ($Action -eq 'wait') { exit 0 }
            # Never press an ambiguous or unavailable control.
            if ($matches.Count -eq 1 -and $matches[0].Current.IsEnabled) {
                $item=$matches[0]
                if ($Action -eq 'press') {
                    $pattern=$item.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
                    $pattern.Invoke()
                } else {
                    $pattern=$item.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
                    $pattern.SetValue($InputValue)
                }
                exit 0
            }
        }
        Start-Sleep -Milliseconds 200
    } while ($clock.ElapsedMilliseconds -lt $TimeoutMs)
    exit 2
} catch {
    # Do not emit UI contents or input values.
    exit 3
}
