param([int]$X = 0, [int]$Y = 0, [switch]$Active)
# 用 Excel COM 把屏幕坐标换算成单元格：输出单行 JSON 给 CINSIDEmini 主进程解析
# -Active：只取当前活动工作簿信息（用户手动切换 Excel 时用，不依赖点击坐标）
$ErrorActionPreference = 'Stop'
function Emit($obj) { $obj | ConvertTo-Json -Compress }
# 未保存的新工作簿 FullName 只有「工作簿1」这种名字，不是磁盘路径；
# 必须返回空路径，否则 dock 会把它当成文件路径去后端读取。
function Get-BookPath($wb) {
  try {
    $full = [string]$wb.FullName
    if ($full -and ($full.Contains('\') -or $full.Contains('/'))) { return $full }
  } catch { }
  return ''
}
try {
  $xl = [System.Runtime.InteropServices.Marshal]::GetActiveObject('Excel.Application')
  if (-not $xl) { Emit @{ ok = $false; error = 'Excel 未运行' }; exit 0 }
  $win = $xl.ActiveWindow
  if (-not $win) { Emit @{ ok = $false; error = '没有活动工作簿' }; exit 0 }
  if ($Active) {
    $file = ''
    $name = ''
    try { $file = Get-BookPath $xl.ActiveWorkbook; $name = [string]$xl.ActiveWorkbook.Name } catch { }
    $sheet = ''
    try { $sheet = [string]$xl.ActiveSheet.Name } catch { }
    Emit @{ ok = $true; active = $true; file = $file; name = $name; sheet = $sheet }
    exit 0
  }
  $range = $win.RangeFromPoint($X, $Y)
  if (-not $range) { Emit @{ ok = $false; error = '光标不在表格区域内' }; exit 0 }
  $col = $range.EntireColumn
  $headCell = $col.Cells.Item(1, 1)
  $addr = [string]$headCell.Address($false, $false)
  $letter = ($addr -replace '\d', '')
  $header = ''
  try { if ($null -ne $headCell.Value2) { $header = [string]$headCell.Value2 } } catch { }
  $sheet = ''
  try { $sheet = [string]$range.Worksheet.Name } catch { }
  $file = ''
  try { $file = Get-BookPath $xl.ActiveWorkbook } catch { }
  Emit @{
    ok      = $true
    col     = $letter
    colName = $header.Trim()
    sheet   = $sheet
    file    = $file
    row     = [int]$range.Row
  }
} catch {
  Emit @{ ok = $false; error = $_.Exception.Message }
}
