# 部署 CrossDrop 官网到 Cloudflare Pages（项目 crossdrop）
# 前提：已设置环境变量 CLOUDFLARE_API_TOKEN（Pages:Edit 权限）与 CLOUDFLARE_ACCOUNT_ID
$ErrorActionPreference = "Stop"

if (-not $env:CLOUDFLARE_API_TOKEN) {
    Write-Error "缺少环境变量 CLOUDFLARE_API_TOKEN"
    exit 1
}
if (-not $env:CLOUDFLARE_ACCOUNT_ID) {
    Write-Error "缺少环境变量 CLOUDFLARE_ACCOUNT_ID"
    exit 1
}

# 本机访问 api.cloudflare.com 的 IPv6 容易卡住，强制 IPv4 优先
$env:NODE_OPTIONS = "--dns-result-order=ipv4first"
$root = Split-Path $PSScriptRoot -Parent
$siteDir = Join-Path $root "site"

if (-not (Test-Path (Join-Path $siteDir "index.html"))) {
    Write-Error "找不到 $siteDir\index.html"
    exit 1
}

Push-Location $root
try {
    npx -y wrangler@latest pages deploy $siteDir --project-name crossdrop --branch main --commit-dirty=true
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}

Write-Host "官网已部署：https://crossdrop-613.pages.dev" -ForegroundColor Green
