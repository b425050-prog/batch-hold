$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$modelDirectory = Join-Path $repoRoot '.batch-hold\model'
New-Item -ItemType Directory -Path $modelDirectory -Force | Out-Null

$weightPath = Join-Path $modelDirectory 'Batch-Hold-Qwen3-4B.gguf'
$modelSha256 = '7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5'
$modelUrl = 'https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/bc640142c66e1fdd12af0bd68f40445458f3869b/Qwen3-4B-Q4_K_M.gguf'
if (-not (Test-Path -LiteralPath $weightPath -PathType Leaf)) {
    $partial = $weightPath + '.partial'
    Write-Host 'Downloading the 2.50 GB Qwen3 4B model.'
    curl.exe --fail --location --retry 2 --output $partial $modelUrl
    if ($LASTEXITCODE -ne 0) { throw 'Qwen download failed.' }
    if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $modelSha256) {
        throw 'Qwen model checksum mismatch.'
    }
    Move-Item -LiteralPath $partial -Destination $weightPath
}

$runnerDirectory = Join-Path $modelDirectory 'llama'
$executable = Join-Path $runnerDirectory 'llama-server.exe'
if (-not (Test-Path -LiteralPath $executable -PathType Leaf)) {
    $version = 'b13146'
    $archiveName = 'llama-' + $version + '-bin-win-cpu-x64.zip'
    $runnerArchive = Join-Path $modelDirectory $archiveName
    $release = Invoke-RestMethod ('https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/' + $version) -TimeoutSec 25
    $asset = $release.assets | Where-Object name -eq $archiveName | Select-Object -First 1
    if (-not $asset) { throw 'The pinned Windows llama.cpp asset was unavailable.' }
    curl.exe --fail --location --retry 2 --output $runnerArchive $asset.browser_download_url
    if ($LASTEXITCODE -ne 0) { throw 'llama.cpp download failed.' }
    if ($asset.digest -like 'sha256:*') {
        $expected = $asset.digest.Substring(7)
        if ((Get-FileHash -LiteralPath $runnerArchive -Algorithm SHA256).Hash -ne $expected) {
            throw 'llama.cpp asset checksum mismatch.'
        }
    }
    Expand-Archive -LiteralPath $runnerArchive -DestinationPath $runnerDirectory -Force
    if (-not (Test-Path -LiteralPath $executable -PathType Leaf)) { throw 'llama-server.exe was not found after extraction.' }
}
Write-Host 'Local model is ready. Start Batch Hold with npm run demo.'
