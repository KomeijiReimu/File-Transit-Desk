$ErrorActionPreference = 'Stop'
if (!$env:WINDOWS_PFX_BASE64 -or !$env:WINDOWS_PFX_PASSWORD) {
    throw 'Missing Windows signing credentials'
}

# Load directly into the short-lived runner's user key store, never into the workspace.
$cert = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new(
    [Convert]::FromBase64String($env:WINDOWS_PFX_BASE64),
    $env:WINDOWS_PFX_PASSWORD,
    [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::UserKeySet
)
try {
    if (!$cert.HasPrivateKey) { throw 'No private key in Windows certificate' }
    Set-AuthenticodeSignature -LiteralPath $env:EXE -Certificate $cert -HashAlgorithm SHA256 `
        -TimestampServer 'http://timestamp.digicert.com' | Out-Null
    $signature = Get-AuthenticodeSignature -LiteralPath $env:EXE
    if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate -or
        $signature.SignerCertificate.Thumbprint -ne $cert.Thumbprint) {
        throw 'Authenticode signature or timestamp verification failed'
    }
} finally {
    $cert.Dispose()
}
