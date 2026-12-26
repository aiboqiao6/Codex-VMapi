# Windows PowerShell 5.1. Keep this file UTF-8 with BOM.
param([ValidateSet('start','stop','status','logs','password')][string]$Action = 'start')
$ErrorActionPreference = 'Stop'
$Distro = 'Codex-VMapi'
$GuestArgs = @('--distribution', $Distro, '--user', 'root', '--cd', '/', '--exec')

function Get-Registration {
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
    if (Test-Path -LiteralPath $key) {
        Get-ChildItem -LiteralPath $key | ForEach-Object {
            Get-ItemProperty -LiteralPath $_.PSPath
        } | Where-Object { $_.DistributionName -eq $Distro }
    }
}

function Assert-Registration($Entry, $Folder) {
    if (@($Entry).Count -ne 1 -or $Entry.Version -ne 2 -or
        ($Entry.BasePath -replace '^\\\\\?\\','').TrimEnd('\') -ne $Folder -or
        $Entry.PSChildName -notmatch '^\{[0-9a-f-]{36}\}$') {
        throw 'WSL 2 实例路径或标识不匹配，已停止操作。'
    }
}

function Invoke-Wsl {
    & $Wsl @args
    if ($LASTEXITCODE -ne 0) { throw "WSL 操作失败 ($LASTEXITCODE)，请检查硬件虚拟化和 WSL 2。" }
}

function Send-GuestFile([string]$File, [string]$Command) {
    # PS 5.1 pipelines transcode binary data. Send bytes directly to wsl.exe.
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo.FileName = $Wsl
    $process.StartInfo.Arguments = ($GuestArgs -join ' ') + ' ' + $Command
    $process.StartInfo.UseShellExecute = $false
    $process.StartInfo.WorkingDirectory = $PSScriptRoot
    $process.StartInfo.RedirectStandardInput = $true
    $stream = [IO.File]::OpenRead($File)
    try {
        if (!$process.Start()) { throw '无法启动 WSL' }
        try { $stream.CopyTo($process.StandardInput.BaseStream) }
        finally { $process.StandardInput.Close() }
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) { throw "隔离环境命令失败 ($($process.ExitCode))" }
    } finally {
        $stream.Dispose()
        $process.Dispose()
    }
}

function New-Bundle($Destination) {
    $web = @('web/dist')
    if (!(Test-Path -LiteralPath 'web/dist/index.html')) { $web = @(Get-Content -LiteralPath 'scripts/host/bundle-web.txt') }
    & $Tar -cf $Destination -X scripts/host/bundle-exclude.txt -T scripts/host/bundle-files.txt @web
    if ($LASTEXITCODE -ne 0) { throw '无法打包源码，请确认已完整解压。' }
}

function Install-Distribution($Folder) {
    $cpu = $env:PROCESSOR_ARCHITEW6432
    if (!$cpu) { $cpu = $env:PROCESSOR_ARCHITECTURE }
    switch ($cpu) {
        'ARM64' {
            $url = 'https://cdimage.ubuntu.com/releases/24.04/release/ubuntu-24.04.5-wsl-arm64.wsl'
            $sha = '74478b5024d9047397ba79d17c27f73caf85ada4988f88cffc2892d65e6a806b'
        }
        'AMD64' {
            $url = 'https://releases.ubuntu.com/noble/ubuntu-24.04.5-wsl-amd64.wsl'
            $sha = 'bb415d824822c4b878125729af451a5d18fb13d1cf5cbed9a7393ad64ac6039e'
        }
        default { throw '仅支持 x64 或 ARM64 Windows 11。' }
    }
    $archive = Join-Path $Base 'ubuntu.tar.gz'
    if (!(Test-Path -LiteralPath $archive) -or (Get-FileHash -LiteralPath $archive).Hash -ne $sha) {
        Write-Host '正在下载 Ubuntu 24.04…'
        & $Curl -fSL --retry 3 --proto '=https' -o $archive $url
        if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $archive).Hash -ne $sha) {
            throw '系统镜像下载或 SHA-256 校验失败。'
        }
    }
    Invoke-Wsl --import $Distro $Folder $archive --version 2
    $entry = Get-Registration
    Assert-Registration $entry $Folder
    [IO.File]::WriteAllText($Owner, $entry.PSChildName)
    [IO.File]::Delete($archive)
}

function Initialize-Guest {
    $entry = Get-Registration
    if (!$entry) {
        if ($Action -ne 'start') { throw '尚未安装 Codex-VMapi。' }
        if ((Test-Path -LiteralPath $Folder) -or (Test-Path -LiteralPath $Owner)) {
            throw '安装目录已存在但找不到对应发行版，请检查 WSL 注册信息。'
        }
        if (!(Get-Service WslService -ErrorAction SilentlyContinue)) {
            Write-Host '需要管理员批准安装 WSL 2，完成后请按系统提示重启并重新运行 start.cmd。'
            $setup = Start-Process $Wsl -Verb RunAs -ArgumentList '--install --no-distribution' -Wait -PassThru
            if ($setup.ExitCode -notin 0,3010) { throw "WSL 安装失败 ($($setup.ExitCode))" }
            return $false
        }
        Install-Distribution $Folder | Out-Host
        $entry = Get-Registration
    }
    Assert-Registration $entry $Folder
    if (!(Test-Path -LiteralPath $Owner) -or [IO.File]::ReadAllText($Owner) -ne $entry.PSChildName) {
        throw '同名发行版不属于本项目，已停止操作。'
    }
    $ready = Join-Path $Base 'configured'
    if (!(Test-Path -LiteralPath $ready) -or [IO.File]::ReadAllText($ready) -ne $entry.PSChildName) {
        if ($Action -ne 'start') { throw '请先运行 start.cmd 完成初始化。' }
        Send-GuestFile (Join-Path $PSScriptRoot 'deploy/wsl.conf') '/bin/sh -c "cat > /etc/wsl.conf"'
        Invoke-Wsl --terminate $Distro | Out-Host
        [IO.File]::WriteAllText($ready, $entry.PSChildName)
    }
    return $true
}

function Start-Gateway($Show) {
    $bundle = [IO.Path]::GetTempFileName()
    try {
        New-Bundle $bundle
        Send-GuestFile (Join-Path $PSScriptRoot 'scripts/host/standalone.sh') '/bin/sh -c "umask 077; cat > /run/codex-vmapi.sh"'
        Send-GuestFile $bundle "/bin/bash /run/codex-vmapi.sh start $Show wsl"
    } finally { [IO.File]::Delete($bundle) }

    # WSL systemd services alone do not keep the distribution running.
    $keep = $GuestArgs + @('/usr/bin/flock','-n','/run/codex-vmapi.keep','/bin/sleep','infinity')
    Start-Process $Wsl -ArgumentList $keep -WindowStyle Hidden
    for ($i = 0; $i -lt 30; $i++) {
        try {
            $health = Invoke-RestMethod 'http://127.0.0.1:8791/health' -TimeoutSec 2 -MaximumRedirection 0
            if ($health.status -eq 'ok' -and $health.capabilities.deployment_id -eq 'codex-vmapi') {
                Write-Host '控制台 http://127.0.0.1:8791/console    用户名 admin'
                return
            }
        } catch { }
        Start-Sleep 1
    }
    throw '本机端口 8791 转发未就绪，请检查端口占用和 WSL localhostForwarding。'
}

function Test-GuestRunning {
    $running = (& $Wsl --list --running --quiet | Out-String) -replace "\0",''
    if ($LASTEXITCODE -ne 0) { throw '无法读取 WSL 运行状态。' }
    return ($running.TrimStart([char]0xFEFF) -split '\r?\n').Trim() -contains $Distro
}

function Invoke-Management($Action, $Show) {
    if (!(Test-GuestRunning)) {
        if ($Action -in 'status','stop') { Write-Host 'Codex-VMapi 已停止'; return }
        throw '请先启动 Codex-VMapi。'
    }
    Invoke-Wsl @GuestArgs /bin/bash /opt/codex-vmapi/scripts/host/standalone.sh $Action $Show wsl
    if ($Action -eq 'stop') { Invoke-Wsl --terminate $Distro }
}

function Invoke-Desktop {
    if ([Environment]::OSVersion.Platform -ne 'Win32NT' -or [Environment]::OSVersion.Version.Build -lt 22000) {
        throw '请在 Windows 11 中运行。'
    }
    $system = Join-Path $env:SystemRoot 'System32'
    if (![Environment]::Is64BitProcess) { $system = Join-Path $env:SystemRoot 'Sysnative' }
    $Wsl = Join-Path $system 'wsl.exe'
    $Tar = Join-Path $system 'tar.exe'
    $Curl = Join-Path $system 'curl.exe'
    if (!$env:LOCALAPPDATA) { throw '请登录 Windows 用户账户后再运行 start.cmd。' }
    $Base = Join-Path $env:LOCALAPPDATA $Distro
    $Folder = Join-Path $Base 'wsl'
    $Owner = Join-Path $Base 'distribution.id'
    $show = 'no'
    if (![Console]::IsOutputRedirected) { $show = 'yes' }
    if ($Action -eq 'password' -and $show -eq 'no') { throw '请在交互式终端查看初始密码。' }
    if (!(Test-Path -LiteralPath $Wsl)) { throw '未找到 wsl.exe，请安装 Windows Subsystem for Linux。' }
    if ($Action -eq 'start') { [void][IO.Directory]::CreateDirectory($Base) }
    elseif (!(Test-Path -LiteralPath $Base)) { throw '尚未安装 Codex-VMapi。' }
    foreach ($dir in @($Base,$Folder)) {
        if ((Test-Path -LiteralPath $dir) -and ((Get-Item -LiteralPath $dir).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw '安装目录不能是符号链接或目录联接。'
        }
    }
    $lock = [IO.File]::Open((Join-Path $Base 'launcher.lock'),'OpenOrCreate','ReadWrite','None')
    try {
        if (!(Initialize-Guest)) { return }
        if ($Action -eq 'start') { Start-Gateway $show; return }
        if ($Action -eq 'logs') { $lock.Dispose() }
        Invoke-Management $Action $show
    } finally { $lock.Dispose() }
}

if ($MyInvocation.InvocationName -ne '.') {
    $Action = $Action.ToLowerInvariant()
    if ($args.Count) { throw '用法 start.cmd [start|stop|status|logs|password]' }
    Push-Location -LiteralPath $PSScriptRoot
    try { Invoke-Desktop }
    catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
    finally { Pop-Location }
}
