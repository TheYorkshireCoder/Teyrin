param(
    [switch]$Release,
    [string]$Device = "",
    [switch]$SkipBuild,
    [switch]$NoLaunch
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$androidDir = Join-Path $repoRoot "apps\android"

if (-not $env:JAVA_HOME -and (Test-Path "D:\Android\jdks\temurin-21\jdk-21.0.13.1+2")) {
    $env:JAVA_HOME = "D:\Android\jdks\temurin-21\jdk-21.0.13.1+2"
}
if (-not $env:ANDROID_HOME -and (Test-Path "D:\Android\Sdk")) {
    $env:ANDROID_HOME = "D:\Android\Sdk"
}
if (-not $env:ANDROID_SDK_ROOT -and $env:ANDROID_HOME) {
    $env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
}
if (-not $env:ANDROID_AVD_HOME -and (Test-Path "D:\Android\avd")) {
    $env:ANDROID_AVD_HOME = "D:\Android\avd"
}
if (-not $env:GRADLE_USER_HOME -and (Test-Path "D:\Android\gradle")) {
    $env:GRADLE_USER_HOME = "D:\Android\gradle"
}

$sdkRoot = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { $env:ANDROID_SDK_ROOT }
if (-not $sdkRoot) {
    throw "ANDROID_HOME is not set and D:\Android\Sdk was not found."
}

$adbPath = Join-Path $sdkRoot "platform-tools\adb.exe"
if (-not (Test-Path $adbPath)) {
    throw "adb.exe not found at $adbPath"
}

if (-not $SkipBuild) {
    $gradleTask = if ($Release) { "assembleRelease" } else { "assembleDebug" }
    Write-Host "Building Teyrin Android companion ($gradleTask)..." -ForegroundColor Cyan
    Push-Location $androidDir
    try {
        & .\gradlew.bat $gradleTask --no-daemon
        if ($LASTEXITCODE -ne 0) {
            throw "Gradle build failed with exit code $LASTEXITCODE."
        }
    } finally {
        Pop-Location
    }
}

$apkRelative = if ($Release) {
    "app\build\outputs\apk\release\app-release-unsigned.apk"
} else {
    "app\build\outputs\apk\debug\app-debug.apk"
}
$apkPath = Join-Path $androidDir $apkRelative
if (-not (Test-Path $apkPath)) {
    throw "APK not found at $apkPath"
}

$rawDevices = & $adbPath devices
$connected = @()
foreach ($line in $rawDevices) {
    if ($line -match "^([^\s]+)\s+device\s*$") {
        $connected += $Matches[1]
    }
}

if ($connected.Count -eq 0) {
    Write-Host ""
    Write-Host "No Android phone or emulator is currently connected over ADB." -ForegroundColor Yellow
    Write-Host "To install on your physical Android phone:"
    Write-Host "  1. Open Settings -> About phone and tap Build number 7 times to enable Developer options."
    Write-Host "  2. In Developer options, switch on USB debugging (or Wireless debugging and pair with 'adb pair <ip:port>')."
    Write-Host "  3. Connect your phone via USB, accept the RSA prompt on your phone, and re-run .\scripts\install-android.ps1."
    exit 1
}

$targetSerial = if ($Device) { $Device } else { $connected[0] }
if ($connected -notcontains $targetSerial) {
    throw "Requested device '$targetSerial' is not connected. Available devices: $($connected -join ', ')"
}

Write-Host "Installing Teyrin APK onto $targetSerial..." -ForegroundColor Cyan
$androidCli = Join-Path $env:USERPROFILE "AppData\AndroidCLI\android.exe"
$installed = $false
if (Test-Path $androidCli) {
    & $androidCli --sdk="$sdkRoot" install --use-delta-install -s $targetSerial $apkPath
    if ($LASTEXITCODE -eq 0) {
        $installed = $true
    }
}
if (-not $installed) {
    & $adbPath -s $targetSerial install -r $apkPath
    if ($LASTEXITCODE -ne 0) {
        throw "ADB install failed with exit code $LASTEXITCODE."
    }
}

if (-not $NoLaunch) {
    Write-Host "Launching Teyrin on $targetSerial..." -ForegroundColor Cyan
    & $adbPath -s $targetSerial shell am start -n "com.teyrin.companion/.MainActivity"
    if ($LASTEXITCODE -ne 0) {
        throw "Could not launch com.teyrin.companion/.MainActivity"
    }
}

Write-Host "Done! Teyrin Android companion is installed on $targetSerial." -ForegroundColor Green
