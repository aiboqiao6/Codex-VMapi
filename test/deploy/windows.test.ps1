# Run with powershell.exe -NoProfile -File test/deploy/windows.test.ps1
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot/../..").Path
Push-Location -LiteralPath $root
$work = Join-Path ([IO.Path]::GetTempPath()) ("cv test " + [guid]::NewGuid())
[void][IO.Directory]::CreateDirectory($work)
try {
    . ./windows.ps1
    $Folder = 'C:\Path with spaces\Codex-VMapi\wsl'
    $id = [guid]::NewGuid().ToString('B')
    $entry = [pscustomobject]@{Version=2;BasePath="\\?\$Folder";PSChildName=$id}
    Assert-Registration $entry $Folder
    foreach ($bad in @($null, @($entry,$entry), @{Version=1;BasePath=$Folder;PSChildName=$id},
        @{Version=2;BasePath='C:\other';PSChildName=$id})) {
        $rejected = $false
        try { Assert-Registration $bad $Folder } catch { $rejected = $true }
        if (!$rejected) { throw 'Registration collision accepted' }
    }
    Write-Host 'PASS registration and conflict detection'

    $Tar = (Get-Command tar -CommandType Application | Select-Object -First 1).Source
    $archive = Join-Path $work 'source.tar'
    New-Bundle $archive
    $names = & $Tar -tf $archive
    if ($LASTEXITCODE -or $names -notcontains 'scripts/host/standalone.sh' -or
        $names -notcontains 'src/server.mjs' -or $names -match '(^|/)(node_modules|\.runtime|\.env|\.git)(/|$)|\.(key|db|pem|kdbx)$') {
        throw 'Invalid bundle'
    }
    Write-Host "PASS tar inventory $($names.Count)"
    $realArgs = $GuestArgs
    $Wsl = (Get-Process -Id $PID).Path
    $GuestArgs = @('-NoProfile','-NonInteractive','-EncodedCommand')
    $copy = Join-Path $work 'copy.tar'
    $env:CV_TEST_TARGET = $copy
    $script = '$dst=[IO.File]::Create($env:CV_TEST_TARGET); try {[Console]::OpenStandardInput().CopyTo($dst)} finally {$dst.Dispose()}'
    Send-GuestFile $archive ([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script)))
    if ((Get-FileHash -LiteralPath $archive).Hash -ne (Get-FileHash -LiteralPath $copy).Hash) {
        throw 'Binary data corrupted'
    }
    Write-Host 'PASS binary stream SHA-256'
    $GuestArgs = $realArgs
    $Owner = Join-Path $work 'distribution.id'
    $Base = $work
    function Get-Registration { return $entryForTest }
    $entryForTest = $entry
    $rejected = $false
    try { Initialize-Guest } catch { $rejected = $true }
    if (!$rejected) { throw 'Accepted unowned distro' }
    $savedArch = $env:PROCESSOR_ARCHITECTURE
    $savedWow = $env:PROCESSOR_ARCHITEW6432
    $env:PROCESSOR_ARCHITEW6432 = $null
    $Curl = 'Invoke-TestDownload'
    function Invoke-TestDownload {
        [void]$events.Add($args[-1])
        [IO.File]::WriteAllText($args[-2], 'invalid image')
        $script:LASTEXITCODE = 0
    }
    function Invoke-Wsl { [void]$events.Add(($args -join ' ')) }
    $events = New-Object System.Collections.ArrayList
    try {
        foreach ($cpu in @('AMD64','ARM64')) {
            $env:PROCESSOR_ARCHITECTURE = $cpu
            $rejected = $false
            try { Install-Distribution $Folder } catch { $rejected = $_.Exception.Message -match 'SHA-256' }
            if (!$rejected -or $events[-1] -notlike "*-$cpu.wsl") { throw "Unexpected image for $cpu" }
        }
        if ($events.Count -ne 2) { throw 'Corrupt image reached WSL import' }
    } finally {
        $env:PROCESSOR_ARCHITECTURE = $savedArch
        $env:PROCESSOR_ARCHITEW6432 = $savedWow
    }
    Write-Host 'PASS simulated x64/ARM64 selection and invalid image rejection'
    [IO.File]::WriteAllText($Owner, $id)
    $calls = New-Object System.Collections.ArrayList
    function Send-GuestFile($File, $Command) {
        if (!(Test-Path -LiteralPath $File)) { throw "Missing $File" }
        [void]$calls.Add($Command)
    }
    function Invoke-Wsl { [void]$calls.Add(($args -join ' ')) }
    function Start-Process { [void]$calls.Add('keep') }
    function Invoke-RestMethod { @{status='ok';capabilities=@{deployment_id='codex-vmapi'}} }
    if (!(Initialize-Guest) -or !(Initialize-Guest) -or $calls.Count -ne 2 -or
        $calls[1] -ne '--terminate Codex-VMapi') { throw 'First boot or reuse failed' }
    Start-Gateway 'no'
    if ($calls[3] -ne '/bin/bash /run/codex-vmapi.sh start no wsl' -or $calls[4] -ne 'keep') {
        throw 'Wrong bootstrap arguments'
    }
    Write-Host 'PASS simulated WSL initialization and restart'
    function Test-GuestRunning { return $true }
    foreach ($op in @('status','logs','password','stop')) {
        Invoke-Management $op 'yes'
        $expected = "--distribution Codex-VMapi --user root --cd / --exec /bin/bash /opt/codex-vmapi/scripts/host/standalone.sh $op yes wsl"
        if ($calls -notcontains $expected) { throw "Unexpected command for $op" }
    }
    if ($calls.Count -ne 10 -or $calls[9] -ne '--terminate Codex-VMapi') { throw 'Unexpected stop sequence' }
    function Invoke-Wsl {
        if ($args[0] -eq '--terminate') { [void]$calls.Add('unsafe stop') }
        throw 'stop failed'
    }
    $rejected = $false
    try { Invoke-Management 'stop' 'no' } catch { $rejected = $true }
    if (!$rejected -or $calls.Count -ne 10) { throw 'Failed stop was ignored' }
    function Test-GuestRunning { return $false }
    Invoke-Management 'status' 'no'
    Invoke-Management 'stop' 'no'
    Write-Host 'PASS simulated WSL status, logs, password, stop and failure handling'
} finally {
    Pop-Location
    if (Test-Path -LiteralPath $work) { [IO.Directory]::Delete($work, $true) }
}
