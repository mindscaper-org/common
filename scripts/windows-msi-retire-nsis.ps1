# SPDX-License-Identifier: AGPL-3.0-only
# Embedded in the MSI. The project generator binds both identifiers at build time.
$ErrorActionPreference = 'Stop'
$env:PSModulePath = Join-Path $PSHOME 'Modules'
$product = '__SCAPE_NSIS_PRODUCT__'
$key = '__SCAPE_NSIS_GUID__'
$installKey = "Registry::HKEY_LOCAL_MACHINE\SOFTWARE\$key"
$uninstallKey = "Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$key"

if (-not (Test-Path -LiteralPath $uninstallKey)) { exit 0 }

function Assert-ProtectedPath($path, $direct) {
    $item = Get-Item -LiteralPath $path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'The previous installation uses a redirected path.' }
    $acl = Get-Acl -LiteralPath $path
    $sidType = [Security.Principal.SecurityIdentifier]
    $trusted = @('S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    if ($acl.GetOwner($sidType).Value -notin $trusted) { throw 'The previous installation path has an untrusted owner.' }
    # On a containing directory, deleting or replacing the next path component matters.
    $mutation = if ($direct) { 0x500D0156 } else { 0x500D0140 }
    foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted -and
            -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
            ($rule.FileSystemRights -band $mutation)) {
            throw 'The previous installation allows unprivileged modification.'
        }
    }
}

$location = (Get-ItemProperty -LiteralPath $installKey -Name InstallLocation).InstallLocation
if ($location -notmatch '^[A-Za-z]:\\[^<>:"/|?*\x00-\x1f]+$' -or [IO.Path]::GetFullPath($location) -ne $location -or
    ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($location))).DriveType -ne 'Fixed') {
    throw 'The previous installation does not have a canonical local path.'
}
$uninstaller = Join-Path $location "Uninstall $product.exe"
$registration = (Get-ItemProperty -LiteralPath $uninstallKey -Name UninstallString).UninstallString
if ($registration -ne ('"{0}" /allusers' -f $uninstaller)) { throw 'The previous installer registration is invalid.' }

$ancestors = [System.Collections.Generic.Stack[string]]::new()
$ancestor = [IO.Directory]::GetParent($location)
while ($null -ne $ancestor) {
    $ancestors.Push($ancestor.FullName)
    $ancestor = $ancestor.Parent
}
foreach ($parent in $ancestors) { Assert-ProtectedPath $parent $false }
Assert-ProtectedPath $location $true
Assert-ProtectedPath $uninstaller $true

# The NSIS update uninstaller renames installed files into its plugin directory.
# Keep its same-volume staging path within the Win32 path limit for the full payload.
$scratch = Join-Path ([IO.Path]::GetDirectoryName($location)) ([IO.Path]::GetRandomFileName().Substring(0, 8))
if (Test-Path -LiteralPath $scratch) { throw 'The previous installer staging path already exists.' }
[void][IO.Directory]::CreateDirectory($scratch)
$previousTemp = $env:TEMP
$previousTmp = $env:TMP
try {
    Assert-ProtectedPath $scratch $true
    $copy = Join-Path $scratch 'uninstall.exe'
    [IO.File]::Copy($uninstaller, $copy)
    $env:TEMP = $scratch
    $env:TMP = $scratch
    $process = Start-Process -FilePath $copy -WorkingDirectory $scratch `
        -ArgumentList "/S /allusers /KEEP_APP_DATA --updated _?=$location" -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "The previous EXE uninstaller exited with code $($process.ExitCode)." }
    if (Test-Path -LiteralPath $uninstallKey) { throw 'The previous EXE uninstaller left its registration behind.' }
} finally {
    $env:TEMP = $previousTemp
    $env:TMP = $previousTmp
    Remove-Item -LiteralPath $scratch -Recurse -Force
}
