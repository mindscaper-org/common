# SPDX-License-Identifier: AGPL-3.0-only
# Run on a disposable Windows runner. Never overwrite an existing MSI installation.
param(
    [Parameter(Mandatory=$true)][string]$Artifact,
    [Parameter(Mandatory=$true)][ValidateSet('Soundscaper','Framescaper')][string]$ProductName,
    [string]$ExeArtifact
)
$ErrorActionPreference = 'Stop'
$Artifact = (Resolve-Path -LiteralPath $Artifact).Path
$key = "HKEY_LOCAL_MACHINE\Software\Mindscaper\$ProductName\Installation"
$application = Join-Path $env:ProgramFiles $ProductName
$uninstaller = Join-Path $application "Uninstall $ProductName.exe"
if ((Test-Path -LiteralPath $application) -or $null -ne [Microsoft.Win32.Registry]::GetValue($key, 'ManagedByWindowsInstaller', $null)) {
    throw "An existing $ProductName installation must not be modified by this test"
}
if ($ExeArtifact) { $ExeArtifact = (Resolve-Path -LiteralPath $ExeArtifact).Path }
$logParent = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { $env:TEMP }
$logRoot = Join-Path $logParent ("scape-msi-test-" + [guid]::NewGuid())
[void][IO.Directory]::CreateDirectory($logRoot)
$profile = Join-Path $env:APPDATA $ProductName
[void][IO.Directory]::CreateDirectory($profile)
$sentinel = Join-Path $profile ("msi-preservation-" + [guid]::NewGuid() + '.txt')
[IO.File]::WriteAllText($sentinel, 'preserve user data')
$installed = $false
function Invoke-Installer($operation, $label) {
    $log = Join-Path $logRoot "$label.log"
    $arguments = @($operation, ('"' + $Artifact + '"'), '/qn', '/norestart', '/l*v', ('"' + $log + '"'))
    $process = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\msiexec.exe') -ArgumentList $arguments -Wait -PassThru
    if ($process.ExitCode -notin @(0, 3010)) {
        if (Test-Path -LiteralPath $log) {
            Select-String -LiteralPath $log -SimpleMatch 'Return value 3' -Context 12,2 |
                Select-Object -First 1 | ForEach-Object { Write-Host $_.ToString() }
        }
        throw "MSI $label failed with exit code $($process.ExitCode); log: $log"
    }
}
try {
    Invoke-Installer '/i' 'install'
    $installed = $true
    if ([Microsoft.Win32.Registry]::GetValue($key, 'ManagedByWindowsInstaller', 0) -ne 1) { throw 'MSI ownership marker is missing' }
    if (-not (Test-Path -LiteralPath (Join-Path $application "$ProductName.exe"))) { throw 'Per-machine application executable is missing' }
    $productId = $ProductName.ToLowerInvariant()
    foreach ($relative in @("resources\policies\$productId.admx", "resources\policies\en-US\$productId.adml")) {
        [xml]$definition = Get-Content -LiteralPath (Join-Path $application $relative) -Raw
        if ($null -eq $definition.DocumentElement) { throw 'Installed policy template is invalid' }
    }
    Invoke-Installer '/fa' 'repair'
    if ($ExeArtifact) {
        $process = Start-Process -FilePath $ExeArtifact -ArgumentList '/S' -Wait -PassThru
        if ($process.ExitCode -ne 0) { throw "The replacement EXE exited with code $($process.ExitCode)" }
        if ($null -ne [Microsoft.Win32.Registry]::GetValue($key, 'ManagedByWindowsInstaller', $null)) {
            throw 'The replacement EXE left the MSI ownership marker behind'
        }
        if (-not (Test-Path -LiteralPath $uninstaller)) {
            throw "The replacement EXE did not install its uninstaller at $uninstaller"
        }
        $installed = $false
        if ($ProductName -eq 'Soundscaper') {
            $native = Join-Path $application 'resources\runtime\native\soundscaper-professional-host'
            $targets = @(Get-ChildItem -LiteralPath $native -Directory -Filter 'win-*')
            $preset = 'runtime\instrument-data\surge-xt\patches_3rdparty\A.Liv\Keys\Grant Me....fxp'
            if ($targets.Count -ne 1 -or -not (Test-Path -LiteralPath (Join-Path $targets[0].FullName $preset))) {
                throw 'The EXE installer did not preserve the staged Surge XT preset path'
            }
        }
        Invoke-Installer '/i' 'replace-exe'
        $installed = $true
        if ((Test-Path -LiteralPath $uninstaller) -or [Microsoft.Win32.Registry]::GetValue($key, 'ManagedByWindowsInstaller', 0) -ne 1) {
            throw 'MSI replacement of EXE left the old installer in control'
        }
    }
    Invoke-Installer '/x' 'uninstall'
    $installed = $false
    if ($null -ne [Microsoft.Win32.Registry]::GetValue($key, 'ManagedByWindowsInstaller', $null)) { throw 'MSI ownership marker survived uninstall' }
    if ([IO.File]::ReadAllText($sentinel) -ne 'preserve user data') { throw 'MSI modified user preferences' }
    Write-Host "$ProductName MSI installation, repair, uninstall and user-data preservation passed. Logs: $logRoot"
} finally {
    if ($installed -and [Microsoft.Win32.Registry]::GetValue($key, 'ManagedByWindowsInstaller', 0) -eq 1) {
        Invoke-Installer '/x' 'cleanup'
    } elseif (Test-Path -LiteralPath $uninstaller) {
        Start-Process -FilePath $uninstaller -ArgumentList '/S /allusers /KEEP_APP_DATA --updated' -Wait
    }
    Remove-Item -LiteralPath $sentinel -Force -ErrorAction SilentlyContinue
}
