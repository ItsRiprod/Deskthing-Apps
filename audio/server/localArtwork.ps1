param([Parameter(Mandatory = $true)][string]$MediaPath)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$thumbnail = $null
$reader = $null
$inputStream = $null
$image = $null
$outputStream = $null
$result = $null
try {
  # Read one known local media file. Never search a library, open a player or
  # accept remote URLs. MusicView supplies embedded/existing album artwork.
  if ($MediaPath -notmatch '^[A-Za-z]:[\\/]' -or -not [IO.File]::Exists($MediaPath)) { throw 'Not a local file' }
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  Add-Type -AssemblyName System.Drawing
  $null = [Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
  $null = [Windows.Storage.FileProperties.StorageItemThumbnail,Windows.Storage,ContentType=WindowsRuntime]
  $null = [Windows.Storage.FileProperties.ThumbnailMode,Windows.Storage,ContentType=WindowsRuntime]
  $null = [Windows.Storage.Streams.DataReader,Windows.Storage.Streams,ContentType=WindowsRuntime]
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1
  } | Select-Object -First 1
  function Await($operation, [Type]$type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
    $task.Wait()
    $task.Result
  }
  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($MediaPath)) ([Windows.Storage.StorageFile])
  $thumbnail = Await ($file.GetThumbnailAsync([Windows.Storage.FileProperties.ThumbnailMode]::MusicView, [uint32]512)) ([Windows.Storage.FileProperties.StorageItemThumbnail])
  # Windows may return an application icon when the file has no artwork.
  if (-not $thumbnail -or $thumbnail.Type.ToString() -ne 'Image' -or $thumbnail.Size -le 0 -or $thumbnail.Size -gt 4MB) { throw 'No album artwork' }
  $reader = [Windows.Storage.Streams.DataReader]::new($thumbnail.GetInputStreamAt(0))
  $length = [uint32]$thumbnail.Size
  $loaded = Await ($reader.LoadAsync($length)) ([uint32])
  if ($loaded -ne $length) { throw 'Incomplete artwork' }
  $bytes = New-Object byte[] $length
  $reader.ReadBytes($bytes)
  $inputStream = [IO.MemoryStream]::new($bytes, $false)
  $image = [Drawing.Image]::FromStream($inputStream)
  if ($image.Width -gt 2048 -or $image.Height -gt 2048) { throw 'Unexpected artwork dimensions' }
  # The Windows thumbnail can be BMP. PNG works with every existing client and
  # contrast extractor, and avoids sending a large uncompressed bitmap.
  $outputStream = [IO.MemoryStream]::new()
  $image.Save($outputStream, [Drawing.Imaging.ImageFormat]::Png)
  if ($outputStream.Length -gt 4MB) { throw 'Artwork too large' }
  $result = 'data:image/png;base64,' + [Convert]::ToBase64String($outputStream.ToArray())
} catch {
  # Missing artwork, unavailable files and decoder errors are normal misses.
} finally {
  foreach ($resource in @($image, $inputStream, $outputStream, $reader, $thumbnail)) {
    if ($resource) { $resource.Dispose() }
  }
}
ConvertTo-Json -InputObject $result -Compress
