﻿param(
  [Parameter(Mandatory = $true)][int]$ChromePid,
  [Parameter(Mandatory = $true)][int]$CdpPort,
  [int]$MainPid = 0
)

# CINSIDEmini 的 Windows 原生坐标入口（无窗口后台进程）。
# C# 负责鼠标钩子、消息循环和 stdin 命令；PowerShell 仅负责编译启动。
# 只服务于 CINSIDE 启动的受控 Chrome，不监听键盘、不读取剪贴板或网页内容。

try { [Console]::InputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

Add-Type -ReferencedAssemblies @('System.dll', 'System.Core.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll') -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class CinsideMiniNativeHost {
  private delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);
  private delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] private struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  private struct MSLLHOOKSTRUCT { public POINT pt; public uint mouseData, flags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  private struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  private struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)]
  private struct INPUT {
    [FieldOffset(0)] public uint type;
    [FieldOffset(8)] public MOUSEINPUT mi;
    [FieldOffset(8)] public KEYBDINPUT ki;
  }

  [DllImport("user32.dll")] private static extern IntPtr SetWindowsHookEx(int idHook, HookProc proc, IntPtr module, uint threadId);
  [DllImport("user32.dll")] private static extern bool UnhookWindowsHookEx(IntPtr hook);
  [DllImport("user32.dll")] private static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr wParam, IntPtr lParam);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string name);
  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc proc, IntPtr lp);
  [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, EnumProc proc, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr hWnd, ref POINT point);
  [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] private static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hmodWinEventProc, WinEventProc proc, uint idProcess, uint idThread, uint dwFlags);
  [DllImport("user32.dll")] private static extern bool UnhookWinEvent(IntPtr hWinEventHook);
  [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll")] private static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] private static extern IntPtr SetActiveWindow(IntPtr hWnd);

  private delegate void WinEventProc(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);

  private static uint _pid;
  private static IntPtr _activeWindow;
  private static IntPtr _hook;
  private static HookProc _proc;
  private static IntPtr _foreHook;
  private static WinEventProc _foreProc;
  private static DateTime _lastExcelNotify = DateTime.MinValue;
  private static IntPtr _lastExcelHwnd = IntPtr.Zero;
  private static bool _excelWasRunning;
  private static bool _excelForegroundSeen;
  private static DateTime _lastExcelProcPoll = DateTime.MinValue;
  private static DateTime _lastMenu = DateTime.MinValue;
  private static DateTime _suppressUntil = DateTime.MinValue;
  private static DateTime _menuOpenedAt = DateTime.MinValue;
  private static bool _menuOpen;
  private static IntPtr _menuHwnd;
  private static uint _mainPid;
  private static readonly object ExcelLock = new object();
  private static readonly object OutputLock = new object();

  private static void Send(object payload) {
    // 不引入 JSON 库：协议字段均为数字/固定字符串，手工编码足够且可检查。
    var d = payload as Dictionary<string, string>;
    if (d != null) {
      var parts = new List<string>();
      foreach (var kv in d) parts.Add(JsonString(kv.Key) + ":" + JsonString(kv.Value));
      WriteLine("{" + string.Join(",", parts) + "}");
      return;
    }
  }

  private static string JsonString(string s) {
    if (s == null) return "null";
    var sb = new StringBuilder(s.Length + 8);
    sb.Append('"');
    foreach (char c in s) {
      if (c == '"' || c == '\\') { sb.Append('\\').Append(c); }
      else if (c == '\n') sb.Append("\\n");
      else if (c == '\r') sb.Append("\\r");
      else if (c == '\t') sb.Append("\\t");
      else sb.Append(c);
    }
    sb.Append('"');
    return sb.ToString();
  }

  private static void WriteLine(string line) {
    lock (OutputLock) {
      try { Console.Out.WriteLine(line); Console.Out.Flush(); } catch {}
    }
  }

  private static void Emit(string kind, string id = "", string extra = "") {
    var fields = new Dictionary<string, string> { { "kind", kind } };
    if (!string.IsNullOrEmpty(id)) fields["id"] = id;
    if (!string.IsNullOrEmpty(extra)) fields["extra"] = extra;
    Send(fields);
  }

  private static IntPtr FindMainWindow() {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate(IntPtr h, IntPtr lp) {
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (pid != _pid || !IsWindowVisible(h) || GetWindowTextLength(h) <= 0) return true;
      found = h;
      return false;
    }, IntPtr.Zero);
    return found;
  }

  private static POINT ClientOrigin(IntPtr main) {
    var p = new POINT();
    if (main != IntPtr.Zero) ClientToScreen(main, ref p);
    return p;
  }

  private static RECT? ContentRect(IntPtr root) {
    RECT best = new RECT();
    int bestArea = 0;
    EnumChildWindows(root, delegate(IntPtr h, IntPtr lp) {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(256);
      GetClassName(h, sb, sb.Capacity);
      if (sb.ToString() != "Chrome_RenderWidgetHostHWND") return true;
      RECT r;
      if (!GetWindowRect(h, out r)) return true;
      int area = Math.Max(0, r.Right - r.Left) * Math.Max(0, r.Bottom - r.Top);
      if (area > bestArea) { bestArea = area; best = r; }
      return true;
    }, IntPtr.Zero);
    return bestArea > 0 ? best : (RECT?)null;
  }

  private static bool IsTopChromePoint(int x, int y, bool force) {
    IntPtr foreground = GetForegroundWindow();
    uint pid;
    GetWindowThreadProcessId(foreground, out pid);
    if (pid != _pid) return false;
    _activeWindow = foreground;
    if (force) return true;
    RECT? r = ContentRect(foreground);
    return r.HasValue && y < r.Value.Top && y >= -8;
  }

  private static bool IsExcelWindow(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return false;
    var sb = new StringBuilder(256);
    GetClassName(hwnd, sb, sb.Capacity);
    string cls = sb.ToString();
    if (cls.IndexOf("XLMAIN", StringComparison.OrdinalIgnoreCase) >= 0) return true;
    // WPS 表格的主窗口类名不是 XLMAIN，用进程名兜底（et.exe / ket.exe）。
    try {
      uint pid;
      GetWindowThreadProcessId(hwnd, out pid);
      string name = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant();
      return name == "excel" || name == "et" || name == "ket";
    } catch { return false; }
  }

  // 按屏幕坐标判断指针是否在 Excel 窗口上。菜单展开时前台可能是 #32768 菜单窗口，
  // 只看 GetForegroundWindow 会漏掉这一次右键按下，导致 Excel 原生菜单同时弹出。
  private static bool IsExcelAt(POINT pt, IntPtr foreground) {
    try {
      IntPtr h = WindowFromPoint(pt);
      IntPtr root = GetAncestor(h, 2); // GA_ROOT
      if (IsExcelWindow(root)) return true;
    } catch {}
    return IsExcelWindow(foreground);
  }

  // ===== Excel COM（常驻进程内调用，避免每次右键新起 PowerShell 的 300~800ms 开销）=====
  private static object ComGet(object o, string name, params object[] args) {
    if (o == null) return null;
    return o.GetType().InvokeMember(name, BindingFlags.GetProperty, null, o, args);
  }

  private static object ComCall(object o, string name, params object[] args) {
    if (o == null) return null;
    return o.GetType().InvokeMember(name, BindingFlags.InvokeMethod, null, o, args);
  }

  private static string ComStr(object o, string name) {
    try { return Convert.ToString(ComGet(o, name)) ?? ""; } catch { return ""; }
  }

  // 取当前活动工作簿；Excel 未运行/正在弹模态框时返回 null，不阻塞鼠标钩子线程。
  private static object GetExcelApp() {
    try { return Marshal.GetActiveObject("Excel.Application"); } catch { return null; }
  }

  private static object GetExcelWindow(object app) {
    try { return ComGet(app, "ActiveWindow"); } catch { return null; }
  }

  // 把右键位置所在的整列选中（等价于左键点列头），并返回列信息。
  // 在后台 STA 线程执行：COM 调用可能因为 Excel 正忙而短暂阻塞，不能卡住低级鼠标钩子。
  private static Dictionary<string, string> ExcelAtPoint(int x, int y, bool selectColumn) {
    var result = new Dictionary<string, string>();
    result["ok"] = "0";
    lock (ExcelLock) {
      try {
        object app = GetExcelApp();
        if (app == null) { result["error"] = "Excel 未运行"; return result; }
        object win = GetExcelWindow(app);
        if (win == null) {
          // 窗口没激活时 ActiveWindow 可能为空：退到 Excel 的第一个窗口再试
          try {
            object wins = ComGet(app, "Windows");
            if (Convert.ToInt32(ComGet(wins, "Count")) > 0) win = ComGet(wins, "Item", 1);
          } catch {}
        }
        if (win == null) { result["error"] = "没有活动工作簿"; return result; }
        object range = ComCall(win, "RangeFromPoint", x, y);
        if (range == null) { result["error"] = "光标不在表格区域"; return result; }

        int colNum = Convert.ToInt32(ComGet(range, "Column"));
        int rowNum = Convert.ToInt32(ComGet(range, "Row"));
        object ws = ComGet(range, "Worksheet");
        string sheet = ComStr(ws, "Name");
        string header = "";
        try {
          object cells = ComGet(ComGet(range, "EntireColumn"), "Cells");
          object head = ComGet(cells, "Item", 1, 1);
          object v = ComGet(head, "Value2");
          if (v != null) header = Convert.ToString(v).Trim();
        } catch {}

        if (selectColumn) {
          // 右键要像点列头一样把这一列选中；Excel 忙/窗口未激活时 Select 可能失败 → 激活后重试一次
          try { ComCall(ComGet(range, "EntireColumn"), "Select"); }
          catch (Exception e1) {
            result["selErr"] = e1.Message;
            try {
              ComCall(app, "Activate");
              ComCall(ComGet(range, "EntireColumn"), "Select");
              result["selErr"] = "";
            } catch (Exception e2) { result["selErr"] = result["selErr"] + " / " + e2.Message; }
          }
        }

        object wb = ComGet(app, "ActiveWorkbook");
        string full = ComStr(wb, "FullName");
        // 未保存的新工作簿 FullName 只有「工作簿1」，不是磁盘路径
        string file = (full.IndexOf('\\') >= 0 || full.IndexOf('/') >= 0) ? full : "";
        string name = ComStr(wb, "Name");

        result["ok"] = "1";
        result["col"] = ColumnLetter(colNum);
        result["colName"] = header;
        result["sheet"] = sheet;
        result["file"] = file;
        result["name"] = name;
        result["row"] = rowNum.ToString();
        return result;
      } catch (Exception e) {
        result["error"] = e.Message;
        return result;
      }
    }
  }

  private static string ColumnLetter(int n) {
    var sb = new StringBuilder();
    while (n > 0) {
      int m = (n - 1) % 26;
      sb.Insert(0, (char)('A' + m));
      n = (n - 1) / 26;
    }
    return sb.ToString();
  }

  private static int ColumnIndex(string letters) {
    int n = 0;
    foreach (char c in (letters ?? "").Trim().ToUpperInvariant()) {
      if (c < 'A' || c > 'Z') break;
      n = n * 26 + (c - 'A' + 1);
    }
    return n;
  }

  private static object GetWorkbook(object app, string path) {
    // 优先匹配 FullName；未保存工作簿 FullName 只是名字，调用方传空 path 时用 ActiveWorkbook
    if (string.IsNullOrEmpty(path)) return ComGet(app, "ActiveWorkbook");
    object wbs = ComGet(app, "Workbooks");
    int count = Convert.ToInt32(ComGet(wbs, "Count"));
    string norm = path.Replace('/', '\\');
    for (int i = 1; i <= count; i++) {
      object wb = ComGet(wbs, "Item", i);
      string full = ComStr(wb, "FullName").Replace('/', '\\');
      if (string.Equals(full, norm, StringComparison.OrdinalIgnoreCase)) return wb;
    }
    return null;
  }

  private static object GetWorksheet(object wb, string sheet) {
    if (wb == null) return null;
    if (string.IsNullOrEmpty(sheet)) return ComGet(wb, "ActiveSheet");
    try { return ComGet(ComGet(wb, "Worksheets"), "Item", sheet); } catch { return ComGet(wb, "ActiveSheet"); }
  }

  private static Dictionary<string, string> ExcelReadCell(string path, string sheet, string col, int row) {
    var r = new Dictionary<string, string>();
    r["ok"] = "0";
    lock (ExcelLock) {
      try {
        object app = GetExcelApp();
        if (app == null) { r["error"] = "Excel 未运行"; return r; }
        object wb = GetWorkbook(app, path);
        if (wb == null) { r["error"] = "工作簿未在 Excel 中打开"; return r; }
        object ws = GetWorksheet(wb, sheet);
        int ci = ColumnIndex(col);
        if (ws == null || ci <= 0 || row <= 0) { r["error"] = "单元格参数无效"; return r; }
        object cell = ComGet(ws, "Cells", row, ci);
        object v = ComGet(cell, "Text"); // Text 是格式化后的显示值，避免日期变序列号
        r["ok"] = "1";
        r["value"] = v == null ? "" : Convert.ToString(v, CultureInfo.CurrentCulture);
        r["row"] = row.ToString();
        r["col"] = col;
        return r;
      } catch (Exception e) { r["error"] = e.Message; return r; }
    }
  }

  private static Dictionary<string, string> ExcelWriteCell(string path, string sheet, string col, int row, string value) {
    var r = new Dictionary<string, string>();
    r["ok"] = "0";
    lock (ExcelLock) {
      try {
        object app = GetExcelApp();
        if (app == null) { r["error"] = "Excel 未运行"; return r; }
        object wb = GetWorkbook(app, path);
        if (wb == null) { r["error"] = "工作簿未在 Excel 中打开"; return r; }
        object ws = GetWorksheet(wb, sheet);
        int ci = ColumnIndex(col);
        if (ws == null || ci <= 0 || row <= 0) { r["error"] = "单元格参数无效"; return r; }
        object cell = ComGet(ws, "Cells", row, ci);
        // 以文本写入，避免护照号/长数字被 Excel 自动转科学计数法
        ComSet(cell, "NumberFormat", "@");
        ComSet(cell, "Value2", value ?? "");
        r["ok"] = "1";
        r["row"] = row.ToString();
        r["col"] = col;
        return r;
      } catch (Exception e) { r["error"] = e.Message; return r; }
    }
  }

  // Excel 原生单元格高亮（Interior 填充 + 字体颜色）：审查不一致的格子标红；color 为空 = 清除高亮复原。
  // 颜色用 6 位 RGB 十六进制（如 FFC7CE），Excel 的 Color 是 BGR 整数，需要转换。
  private static Dictionary<string, string> ExcelMarkCell(string path, string sheet, string col, int row, string color, string fontColor) {
    var r = new Dictionary<string, string>();
    r["ok"] = "0";
    lock (ExcelLock) {
      try {
        object app = GetExcelApp();
        if (app == null) { r["error"] = "Excel 未运行"; return r; }
        object wb = GetWorkbook(app, path);
        if (wb == null) { r["error"] = "工作簿未在 Excel 中打开"; return r; }
        object ws = GetWorksheet(wb, sheet);
        int ci = ColumnIndex(col);
        if (ws == null || ci <= 0 || row <= 0) { r["error"] = "单元格参数无效"; return r; }
        object cell = ComGet(ws, "Cells", row, ci);
        object interior = ComGet(cell, "Interior");
        object fontObj = null;
        try { fontObj = ComGet(cell, "Font"); } catch {}
        if (string.IsNullOrEmpty(color)) {
          // 只清我们自己打的红标（FFC7CE → BGR 0xCEC7FF），不碰用户原有的填充
          int cur = -1;
          try { cur = Convert.ToInt32(ComGet(interior, "Color")); } catch {}
          if (cur == 0xCEC7FF) {
            ComSet(interior, "Pattern", -4142); // xlNone：去掉填充
            if (fontObj != null) ComSet(fontObj, "ColorIndex", -4105); // xlColorIndexAutomatic：字体恢复自动色
          }
        } else {
          ComSet(interior, "Color", HexToBgr(color));
          ComSet(interior, "Pattern", 1); // xlSolid
          if (fontObj != null && !string.IsNullOrEmpty(fontColor)) ComSet(fontObj, "Color", HexToBgr(fontColor));
        }
        r["ok"] = "1";
        r["row"] = row.ToString();
        r["col"] = col;
        return r;
      } catch (Exception e) { r["error"] = e.Message; return r; }
    }
  }

  private static int HexToBgr(string hex) {
    string s = (hex ?? "").Trim().TrimStart('#');
    if (s.Length == 3) s = "" + s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
    if (s.Length != 6) return 0;
    int rgb;
    if (!int.TryParse(s, System.Globalization.NumberStyles.HexNumber, CultureInfo.InvariantCulture, out rgb)) return 0;
    return ((rgb & 0xFF) << 16) | (rgb & 0x00FF00) | ((rgb >> 16) & 0xFF);
  }

  private static void ComSet(object o, string name, object value) {
    o.GetType().InvokeMember(name, BindingFlags.SetProperty, null, o, new[] { value });
  }

  // 读取工作表已用区域：表头行取前 30 行里第一个非空行，数据行返回真实行号。
  // 输出 JSON 由主进程直接转发给 dock（字段与后端 /api/mini/excel/data 对齐）。
  private static string ExcelDataJson(string path, string sheet, int limit) {
    lock (ExcelLock) {
      try {
        object app = GetExcelApp();
        if (app == null) return "{\"ok\":false,\"error\":\"Excel 未运行\"}";
        object wb = GetWorkbook(app, path);
        if (wb == null) return "{\"ok\":false,\"error\":\"工作簿未在 Excel 中打开\"}";
        object ws = GetWorksheet(wb, sheet);
        if (ws == null) return "{\"ok\":false,\"error\":\"没有活动工作表\"}";

        object used = ComGet(ws, "UsedRange");
        int firstRow = Convert.ToInt32(ComGet(used, "Row"));
        int firstCol = Convert.ToInt32(ComGet(used, "Column"));
        // Range.Rows / Columns 返回 Range 对象，数量要取 Count
        int rows = Convert.ToInt32(ComGet(ComGet(used, "Rows"), "Count"));
        int cols = Convert.ToInt32(ComGet(ComGet(used, "Columns"), "Count"));
        if (rows <= 0 || cols <= 0) return "{\"ok\":true,\"header_row\":1,\"columns\":[],\"rows\":[],\"live\":true}";

        int lastRow = firstRow + rows - 1;
        int lastCol = firstCol + cols - 1;
        // 一次 Value2 批量取回，避免逐格 COM 调用（300 行 × 10 列会很慢）。
        // 只有一个单元格时 Value2 返回标量，统一包成 1×1 数组。
        object rawVals = ComGet(used, "Value2");
        object[,] vals = rawVals as object[,];
        if (vals == null && rows == 1 && cols == 1 && rawVals != null) {
          vals = new object[1, 1];
          vals[1, 1] = rawVals;
        }

        int headerOffset = -1;
        int scanMax = Math.Min(30, rows);
        for (int ri = 1; ri <= scanMax && headerOffset < 0; ri++) {
          for (int ci = 1; ci <= cols; ci++) {
            object v = vals == null ? null : vals[ri, ci];
            if (v != null && Convert.ToString(v).Trim().Length > 0) { headerOffset = ri; break; }
          }
        }
        if (headerOffset < 0) {
          // 空白表：给 A~H 默认列，方便直接选列
          var def = new StringBuilder();
          for (int i = 1; i <= 8; i++) {
            if (i > 1) def.Append(',');
            def.Append("{\"col\":\"" + ColumnLetter(i) + "\",\"name\":\"\"}");
          }
          return "{\"ok\":true,\"header_row\":1,\"columns\":[" + def + "],\"rows\":[],\"live\":true}";
        }

        var columns = new StringBuilder();
        int colCount = 0;
        for (int ci = 1; ci <= cols; ci++) {
          object hv = vals == null ? null : vals[headerOffset, ci];
          string name = hv == null ? "" : Convert.ToString(hv).Trim();
          string letter = ColumnLetter(firstCol + ci - 1);
          if (colCount++ > 0) columns.Append(',');
          columns.Append("{\"col\":\"" + letter + "\",\"name\":" + JsonString(name) + "}");
        }

        var rowsJson = new StringBuilder();
        int emitted = 0;
        int headerExcelRow = firstRow + headerOffset - 1;
        for (int ri = headerOffset + 1; ri <= rows && emitted < limit; ri++) {
          bool any = false;
          for (int ci = 1; ci <= cols; ci++) {
            object v = vals == null ? null : vals[ri, ci];
            if (v != null && Convert.ToString(v).Trim().Length > 0) { any = true; break; }
          }
          if (!any) continue;
          if (emitted++ > 0) rowsJson.Append(',');
          int excelRow = firstRow + ri - 1;
          rowsJson.Append("{\"row_index\":" + excelRow + ",\"values\":{");
          bool firstVal = true;
          for (int ci = 1; ci <= cols; ci++) {
            object v = vals == null ? null : vals[ri, ci];
            string sv = v == null ? "" : Convert.ToString(v, CultureInfo.CurrentCulture);
            if (!firstVal) rowsJson.Append(',');
            firstVal = false;
            rowsJson.Append(JsonString(ColumnLetter(firstCol + ci - 1)) + ":" + JsonString(sv));
          }
          rowsJson.Append("}}");
        }

        string sheetName = ComStr(ws, "Name");
        var sheets = new StringBuilder();
        try {
          object wss = ComGet(wb, "Worksheets");
          int n = Convert.ToInt32(ComGet(wss, "Count"));
          for (int i = 1; i <= n; i++) {
            if (i > 1) sheets.Append(',');
            sheets.Append(JsonString(ComStr(ComGet(wss, "Item", i), "Name")));
          }
        } catch {}

        return "{\"ok\":true,\"header_row\":" + headerExcelRow +
          ",\"columns\":[" + columns + "],\"rows\":[" + rowsJson + "]" +
          ",\"sheets\":[" + sheets + "],\"sheet\":" + JsonString(sheetName) + ",\"live\":true}";
      } catch (Exception e) {
        return "{\"ok\":false,\"error\":" + JsonString(e.Message) + "}";
      }
    }
  }

  // 取当前活动工作簿信息。Excel 忙/弹窗时返回 null，不影响钩子。
  private static Dictionary<string, string> ExcelActive() {
    var r = new Dictionary<string, string>();
    lock (ExcelLock) {
      try {
        object app = GetExcelApp();
        if (app == null) return null;
        object wb = ComGet(app, "ActiveWorkbook");
        if (wb == null) return null;
        string full = ComStr(wb, "FullName");
        string file = (full.IndexOf('\\') >= 0 || full.IndexOf('/') >= 0) ? full : "";
        r["file"] = file;
        r["name"] = ComStr(wb, "Name");
        try { r["sheet"] = ComStr(ComGet(app, "ActiveSheet"), "Name"); } catch { r["sheet"] = ""; }
        r["ok"] = "1";
        return r;
      } catch { return null; }
    }
  }

  // 前台切换/定时巡检时上报所有打开的工作簿（含未保存的新工作簿）。
  // 执行页要能同时显示多个 Excel 条目，不能只报 ActiveWorkbook。
  private static void EmitExcelActive() {
    System.Threading.Tasks.Task.Run(delegate {
      lock (ExcelLock) {
        try {
          object app = GetExcelApp();
          if (app == null) return;
          object wbs = ComGet(app, "Workbooks");
          if (wbs == null) return;
          int count = Convert.ToInt32(ComGet(wbs, "Count"));
          string actFile = "";
          string actName = "";
          string actSheet = "";
          try {
            object awb = ComGet(app, "ActiveWorkbook");
            if (awb != null) {
              string af = ComStr(awb, "FullName");
              actFile = (af.IndexOf('\\') >= 0 || af.IndexOf('/') >= 0) ? af : "";
              actName = ComStr(awb, "Name");
            }
            try { actSheet = ComStr(ComGet(app, "ActiveSheet"), "Name"); } catch { actSheet = ""; }
          } catch {}
          var f = new Dictionary<string, string> {
            { "kind", "excel-active" },
            { "file", actFile }, { "name", actName }, { "sheet", actSheet },
          };
          var items = new List<string>();
          for (int i = 1; i <= count; i++) {
            object wb = ComGet(wbs, "Item", i);
            if (wb == null) continue;
            string full = ComStr(wb, "FullName");
            string file = (full.IndexOf('\\') >= 0 || full.IndexOf('/') >= 0) ? full : "";
            string name = ComStr(wb, "Name");
            string sheet = "";
            try { sheet = ComStr(ComGet(wb, "ActiveSheet"), "Name"); } catch { sheet = ""; }
            // 未保存工作簿没有磁盘路径，用 ~name 作为 key，避免和磁盘文件冲突
            string key = file.Length > 0 ? file : ("~" + name);
            items.Add("{\"key\":" + JsonString(key) + ",\"file\":" + JsonString(file)
              + ",\"name\":" + JsonString(name) + ",\"sheet\":" + JsonString(sheet) + "}");
          }
          f["workbooks"] = "[" + string.Join(",", items) + "]";
          SendFields(f);
        } catch {}
      }
    });
  }

  private static void SendFields(Dictionary<string, string> fields) {
    var parts = new List<string>();
    foreach (var kv in fields) parts.Add(JsonString(kv.Key) + ":" + JsonString(kv.Value));
    WriteLine("{" + string.Join(",", parts) + "}");
  }

  // 用户手动把 Excel 切到前台时主动通知主进程：不依赖 mini 文件页先选过文件，
  // 执行页也能出现这本工作簿。同一窗口 3 秒内只报一次，避免焦点抖动刷屏。
  private static void OnForegroundChanged(IntPtr hwnd) {
    try {
      if (!IsExcelWindow(hwnd)) return;
      var now = DateTime.Now;
      if (hwnd == _lastExcelHwnd && (now - _lastExcelNotify).TotalMilliseconds < 3000) return;
      _lastExcelHwnd = hwnd;
      _lastExcelNotify = now;
      EmitExcelActive();
    } catch {}
  }

  // 每 0.5s 巡检：Excel 是否还开着窗口 + 前台是否 Excel。
  // * 没有可见的 Excel 窗口（进程退出，或关了窗口但 EXCEL.EXE 被 COM 引用留在后台）
  //   → 发 excel-closed，执行页/边缘栏的 Excel 条目要收掉；
  // * 前台刚切成 Excel → 补报 excel-active（不依赖 SetWinEventHook 事件，漏报也能在 0.5s 内补上）。
  private static bool ExcelWindowExists() {
    try {
      var pids = new HashSet<uint>();
      foreach (var n in new string[] { "excel", "et", "ket" }) {
        var ps = System.Diagnostics.Process.GetProcessesByName(n);
        foreach (var p in ps) {
          try { pids.Add((uint)p.Id); } catch {}
          try { p.Dispose(); } catch {}
        }
      }
      if (pids.Count == 0) return false;
      bool found = false;
      EnumWindows(delegate(IntPtr h, IntPtr lp) {
        if (!IsWindowVisible(h)) return true;
        uint pid;
        GetWindowThreadProcessId(h, out pid);
        if (pids.Contains(pid)) { found = true; return false; }
        return true;
      }, IntPtr.Zero);
      return found;
    } catch { return false; }
  }

  private static void PollExcelState() {
    try {
      var now = DateTime.Now;
      if ((now - _lastExcelProcPoll).TotalMilliseconds < 500) return;
      _lastExcelProcPoll = now;
      bool running = ExcelWindowExists();
      if (running != _excelWasRunning) {
        _excelWasRunning = running;
        if (!running) {
          _excelForegroundSeen = false;
          WriteLine("{\"kind\":\"excel-closed\"}");
        }
      }
      bool fgExcel = false;
      try { fgExcel = IsExcelWindow(GetForegroundWindow()); } catch {}
      if (fgExcel != _excelForegroundSeen) {
        _excelForegroundSeen = fgExcel;
        if (fgExcel) OnForegroundChanged(GetForegroundWindow());
      }
    } catch {}
  }

  private static IntPtr OnMouse(int code, IntPtr wParam, IntPtr lParam) {
    try {
      int msg = (int)wParam;
      // 菜单挂在隐藏锚点上，没有前台焦点，系统不会因点击别处自动关闭。
      // 菜单打开时，按下菜单以外的任意鼠标键都通知主进程收起；
      // 菜单项内的点击放行，否则选项无法触发。
      if (code >= 0 && (msg == 0x0201 || msg == 0x0204 || msg == 0x0207)) {
        var md = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
        if (_menuOpen && !IsMenuPoint(md.pt)) CloseMenu("outside");
      }
      // 外部鼠标点击交给 Windows 原生菜单自己处理（点别处会自动关闭）。
      // 不能在低级钩子里见左键就 closePopup：点菜单项的那一次按下也会被拦掉，
      // 导致选项永远无法触发。这里只处理右键与打字收起。
      if (code >= 0 && (msg == 0x0205 || msg == 0x0204)) {
        bool isUp = msg == 0x0205;
        var data = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
        bool ctrl = (Control.ModifierKeys & Keys.Control) != 0;
        // Excel 前台且没按 Ctrl：右键的「按下」和「抬起」都要吞掉。
        // 只吞抬起时，Excel 会在按下阶段进入自己的菜单模态循环，
        // 导致随后 Electron 弹出的 CINSIDE 菜单被立刻关闭/抢焦点。
        // 想用 Excel 自己的菜单就按 Ctrl + 右键。
        IntPtr fg = GetForegroundWindow();
        if (!ctrl && IsExcelAt(data.pt, fg)) {
          // 菜单刚因外部点击/打字收起时，那次点击的抬起事件不能又触发一次新菜单
          if (DateTime.Now < _suppressUntil) return (IntPtr)1;
          if (isUp) {
            var t = DateTime.Now;
            if ((t - _lastMenu).TotalMilliseconds > 250) {
              _lastMenu = t;
              // 在后台线程做 COM：选中整列 + 读取列名，完成后把完整信息发给主进程，
              // 主进程无需再启动 PowerShell，菜单可在 ~100ms 内弹出。
              int mx = data.pt.X, my = data.pt.Y;
              var sw = System.Diagnostics.Stopwatch.StartNew();
              System.Threading.Tasks.Task.Run(delegate {
                var info = ExcelAtPoint(mx, my, true);
                if (info["ok"] != "1") {
                  // 偶发取不到光标处单元格（Excel 正忙/正在切表）：稍等再试一次
                  System.Threading.Thread.Sleep(120);
                  info = ExcelAtPoint(mx, my, true);
                }
                sw.Stop();
                info["kind"] = "excel-menu";
                info["x"] = mx.ToString();
                info["y"] = my.ToString();
                info["comMs"] = sw.ElapsedMilliseconds.ToString();
                SendFields(info);
              });
            }
          }
          return (IntPtr)1;
        }
        if (IsTopChromePoint(data.pt.X, data.pt.Y, ctrl)) {
          if (isUp) {
            var now = DateTime.Now;
            if ((now - _lastMenu).TotalMilliseconds > 250) {
              _lastMenu = now;
              var origin = ClientOrigin(_activeWindow != IntPtr.Zero ? _activeWindow : FindMainWindow());
              WriteLine("{\"kind\":\"native-menu\",\"x\":" + data.pt.X + ",\"y\":" + data.pt.Y +
                ",\"ox\":" + origin.X + ",\"oy\":" + origin.Y + ",\"pid\":" + _pid + "}");
            }
          }
          return (IntPtr)1;
        }
      }
    } catch {}
    return CallNextHookEx(_hook, code, wParam, lParam);
  }

  // 找到 Electron 菜单窗口：属于主进程、可见、是 1x1 隐藏锚点的 owned 弹窗。
  private static IntPtr FindMenuWindow() {
    if (_mainPid == 0) return IntPtr.Zero;
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate(IntPtr h, IntPtr lp) {
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (pid != _mainPid || !IsWindowVisible(h)) return true;
      if (GetWindow(h, 4) == IntPtr.Zero) return true; // GW_OWNER：菜单是锚点的 owned 窗口
      var cls = new StringBuilder(64);
      GetClassName(h, cls, cls.Capacity);
      if (cls.ToString() != "Chrome_WidgetWin_1") return true;
      RECT r;
      if (!GetWindowRect(h, out r)) return true;
      if (r.Right - r.Left < 8 || r.Bottom - r.Top < 8) return true;
      found = h;
      return false;
    }, IntPtr.Zero);
    return found;
  }

  // 指针是否落在当前菜单（含子菜单）上。
  private static bool IsMenuPoint(POINT pt) {
    IntPtr h = WindowFromPoint(pt);
    if (h == IntPtr.Zero) return false;
    IntPtr root = GetAncestor(h, 2); // GA_ROOT
    if (root == IntPtr.Zero) return false;
    uint pid;
    GetWindowThreadProcessId(root, out pid);
    if (pid != _mainPid) return false;
    var cls = new StringBuilder(64);
    GetClassName(root, cls, cls.Capacity);
    if (cls.ToString() != "Chrome_WidgetWin_1") return false;
    // dock 主面板没有 owner，菜单/子菜单都有隐藏锚点作为 owner
    if (GetWindow(root, 4) != IntPtr.Zero) return true;
    return _menuHwnd != IntPtr.Zero && root == _menuHwnd;
  }

  private static bool IsTypingKey(int vk) {
    if (vk == 0x08 || vk == 0x20) return true; // 退格 / 空格
    if (vk >= 0x30 && vk <= 0x39) return true; // 数字
    if (vk >= 0x41 && vk <= 0x5A) return true; // 字母
    if (vk >= 0x60 && vk <= 0x6F) return true; // 小键盘数字
    if (vk >= 0xBA && vk <= 0xC0) return true; // 符号 ; = , - . / `
    if (vk >= 0xDB && vk <= 0xDF) return true; // 符号 [ \ ] ' 等
    return false;
  }

  // ===== 菜单收起（点击别处 / 打字 / 主进程失焦）=====
  private static void CloseMenu(string reason) {
    if (!_menuOpen) return;
    _menuOpen = false;
    // 250ms 内不再把鼠标事件识别为“新的右键”，避免关闭动作的同一轮点击又弹出菜单
    _suppressUntil = DateTime.Now.AddMilliseconds(250);
    try { WriteLine("{\"kind\":\"menu-close\",\"reason\":\"" + reason + "\"}"); } catch {}
  }

  private static void PollMenuDismiss() {
    if (!_menuOpen) return;
    // 刚弹出的 180ms 内忽略，避免触发菜单的那次右键抬起被误判为「外部点击」
    if ((DateTime.Now - _menuOpenedAt).TotalMilliseconds < 180) return;
    // 只在「打字」时收起：只检测真正的字符键、且必须当前按下。
    // 方向键、Enter、Esc、Tab 是菜单导航/确认键，不能抢在菜单处理前把它关掉；
    // 低位「上次调用后按过」和未知扩展键会残留，误判后会在刚弹出时把菜单关掉。
    for (int vk = 0x08; vk <= 0xDF; vk++) {
      if (!IsTypingKey(vk)) continue;
      if ((GetAsyncKeyState(vk) & 0x8000) != 0) { CloseMenu("type"); return; }
    }
    // 菜单窗口已被系统销毁（用户按 Esc / 选中项）→ 同步状态
    if (_menuHwnd == IntPtr.Zero) _menuHwnd = FindMenuWindow();
    if (_menuHwnd != IntPtr.Zero && !IsWindowVisible(_menuHwnd)) CloseMenu("closed");
  }

  private static void Click(int x, int y) {
    var main = _activeWindow != IntPtr.Zero && IsWindowVisible(_activeWindow) ? _activeWindow : FindMainWindow();
    if (main != IntPtr.Zero) SetForegroundWindow(main);
    Thread.Sleep(100);
    SetCursorPos(x, y);
    Thread.Sleep(70);
    var inputs = new INPUT[2];
    inputs[0].type = 0; inputs[0].mi.dwFlags = 0x0002;
    inputs[1].type = 0; inputs[1].mi.dwFlags = 0x0004;
    SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  private static void TypeText(string text) {
    if (string.IsNullOrEmpty(text)) return;
    var inputs = new List<INPUT>();
    foreach (char ch in text) {
      var down = new INPUT { type = 1 };
      down.ki.wScan = ch; down.ki.dwFlags = 0x0004;
      var up = down; up.ki.dwFlags = 0x0004 | 0x0002;
      inputs.Add(down); inputs.Add(up);
    }
    SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT)));
  }

  private static int ParseInt(string json, string key, int fallback) {
    var m = System.Text.RegularExpressions.Regex.Match(json, "\"" + key + "\"\\s*:\\s*(-?\\d+)");
    int v;
    return m.Success && int.TryParse(m.Groups[1].Value, out v) ? v : fallback;
  }

  private static string ParseString(string json, string key) {
    var m = System.Text.RegularExpressions.Regex.Match(json, "\"" + key + "\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*)\"");
    if (!m.Success) return "";
    return m.Groups[1].Value.Replace("\\n", "\n").Replace("\\r", "\r").Replace("\\\"", "\"").Replace("\\\\", "\\");
  }

  // 找到受控 Chrome 的主窗口：优先标题匹配当前标签，其次取面积最大的普通窗口。
  private static IntPtr FindChromeWindow(string title) {
    if (_pid == 0) return IntPtr.Zero;
    IntPtr best = IntPtr.Zero;
    int bestArea = -1;
    bool bestMatched = false;
    string probe = "";
    if (!string.IsNullOrEmpty(title)) {
      probe = title.Length > 24 ? title.Substring(0, 24) : title;
    }
    EnumWindows(delegate(IntPtr h, IntPtr lp) {
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (pid != _pid || !IsWindowVisible(h)) return true;
      if (GetWindow(h, 4) != IntPtr.Zero) return true; // GW_OWNER：跳过弹窗/附属窗
      var cls = new StringBuilder(64);
      GetClassName(h, cls, cls.Capacity);
      if (cls.ToString() != "Chrome_WidgetWin_1") return true;
      int len = GetWindowTextLength(h);
      if (len <= 0) return true;
      bool matched = false;
      if (probe.Length > 0) {
        var sb = new StringBuilder(len + 2);
        GetWindowText(h, sb, sb.Capacity);
        matched = sb.ToString().StartsWith(probe, StringComparison.Ordinal);
      }
      RECT r;
      if (!GetWindowRect(h, out r)) return true;
      int area = Math.Max(0, r.Right - r.Left) * Math.Max(0, r.Bottom - r.Top);
      if ((matched && !bestMatched) || (matched == bestMatched && area > bestArea)) {
        best = h;
        bestArea = area;
        bestMatched = matched;
      }
      return true;
    }, IntPtr.Zero);
    return best;
  }

  private static IntPtr FindExcelWindow() {
    IntPtr best = IntPtr.Zero;
    int bestArea = -1;
    EnumWindows(delegate(IntPtr h, IntPtr lp) {
      if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return true;
      if (!IsExcelWindow(h)) return true;
      RECT r;
      if (!GetWindowRect(h, out r)) return true;
      int area = Math.Max(0, r.Right - r.Left) * Math.Max(0, r.Bottom - r.Top);
      if (area > bestArea) { best = h; bestArea = area; }
      return true;
    }, IntPtr.Zero);
    return best;
  }

  // Windows 会拒绝后台进程直接 SetForegroundWindow。临时附着到当前前台线程，
  // 让置前操作具备与用户点击相同的输入状态；最后用真实前台窗口校验，而不是只返回“找到了”。
  private static bool ForceForegroundWindow(IntPtr h) {
    if (h == IntPtr.Zero) return false;
    if (IsIconic(h)) ShowWindow(h, 9); // SW_RESTORE
    else ShowWindow(h, 5);             // SW_SHOW
    IntPtr foreground = GetForegroundWindow();
    uint ignoredPid;
    uint foregroundThread = foreground != IntPtr.Zero ? GetWindowThreadProcessId(foreground, out ignoredPid) : 0;
    uint currentThread = GetCurrentThreadId();
    bool attached = false;
    if (foregroundThread != 0 && foregroundThread != currentThread) {
      try { attached = AttachThreadInput(currentThread, foregroundThread, true); } catch {}
    }
    try {
      SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040); // HWND_TOP
      BringWindowToTop(h);
      SetForegroundWindow(h);
      SetActiveWindow(h);
    } finally {
      if (attached) { try { AttachThreadInput(currentThread, foregroundThread, false); } catch {} }
    }
    if (GetForegroundWindow() == h) return true;
    // 兜底：短暂提到 HWND_TOPMOST 再取消，只用于越过普通窗口层级，不改变 mini 的置顶状态。
    try {
      SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);
      SetForegroundWindow(h);
      SetWindowPos(h, new IntPtr(-2), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);
    } catch {}
    return GetForegroundWindow() == h;
  }

  private static bool FocusChromeWindow(string title) {
    IntPtr h = FindChromeWindow(title);
    return ForceForegroundWindow(h);
  }

  private static void HandleCommand(string line) {
    try {
      string cmd = ParseString(line, "cmd");
      string id = ParseString(line, "id");
      if (cmd == "quit") { Application.Exit(); return; }
      if (cmd == "excel-read" || cmd == "excel-write" || cmd == "excel-data" || cmd == "excel-mark") {
        // COM 可能因 Excel 正忙而短暂阻塞，放到后台线程，避免卡住鼠标钩子。
        string path = ParseString(line, "path");
        string sheet = ParseString(line, "sheet");
        string col = ParseString(line, "col");
        string value = ParseString(line, "value");
        string color = ParseString(line, "color");
        string fontColor = ParseString(line, "font");
        int row = ParseInt(line, "row", 0);
        int limit = ParseInt(line, "limit", 300);
        System.Threading.Tasks.Task.Run(delegate {
          if (cmd == "excel-data") {
            string json = ExcelDataJson(path, sheet, Math.Max(1, Math.Min(limit, 1000)));
            WriteLine("{\"kind\":\"excel-data\",\"id\":" + JsonString(id) + ",\"data\":" + json + "}");
            return;
          }
          var r = cmd == "excel-read"
            ? ExcelReadCell(path, sheet, col, row)
            : (cmd == "excel-mark"
              ? ExcelMarkCell(path, sheet, col, row, color, fontColor)
              : ExcelWriteCell(path, sheet, col, row, value));
          r["kind"] = "excel-result";
          r["id"] = id;
          SendFields(r);
        });
        return;
      }
      if (cmd == "click") {
        int x = ParseInt(line, "x", 0), y = ParseInt(line, "y", 0);
        var rxMatch = System.Text.RegularExpressions.Regex.IsMatch(line, "\"rx\"\\s*:");
        var ryMatch = System.Text.RegularExpressions.Regex.IsMatch(line, "\"ry\"\\s*:");
        if (rxMatch && ryMatch) {
          var origin = ClientOrigin(FindMainWindow());
          x = origin.X + ParseInt(line, "rx", 0);
          y = origin.Y + ParseInt(line, "ry", 0);
        }
        Click(x, y);
        Emit("clicked", id);
      } else if (cmd == "type") {
        TypeText(ParseString(line, "text"));
        Emit("typed", id);
      } else if (cmd == "focus") {
        bool ok = FocusChromeWindow(ParseString(line, "title"));
        Emit("focused", id, ok ? "1" : "0");
      } else if (cmd == "focus-excel") {
        bool ok = ForceForegroundWindow(FindExcelWindow());
        Emit("focused", id, ok ? "1" : "0");
      } else if (cmd == "menu-open") {
        _menuOpen = true;
        _menuOpenedAt = DateTime.Now;
        _menuHwnd = IntPtr.Zero;
        _suppressUntil = DateTime.MinValue;
      } else if (cmd == "menu-close") {
        _menuOpen = false;
        _menuHwnd = IntPtr.Zero;
      }
    } catch (Exception e) {
      Emit("error", ParseString(line, "id"), e.Message);
    }
  }

  public static void Run(int chromePid, int mainPid) {
    _pid = (uint)chromePid;
    _mainPid = (uint)mainPid;
    try { SetProcessDPIAware(); } catch {}
    _proc = OnMouse;
    _hook = SetWindowsHookEx(14, _proc, GetModuleHandle(null), 0);
    if (_hook == IntPtr.Zero) { Emit("error", "", "SetWindowsHookEx failed"); return; }
    WriteLine("{\"kind\":\"ready\",\"pid\":" + chromePid + "}");

    var reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
    System.Threading.Tasks.Task.Run(delegate {
      try {
        string line;
        while ((line = reader.ReadLine()) != null) HandleCommand(line);
      } catch {}
      Application.Exit();
    });

    var timer = new System.Windows.Forms.Timer { Interval = 120 };
    timer.Tick += delegate {
      PollMenuDismiss();
      PollExcelState();
      // ChromePid<=0 表示「没有受控 Chrome，只服务 Excel 右键」，
      // 不能拿 0 去 GetProcessById（会抛异常并导致整个钩子退出）。
      if (chromePid > 0) {
        try {
          var p = System.Diagnostics.Process.GetProcessById(chromePid);
          if (p.HasExited) Application.Exit();
        } catch { Application.Exit(); }
      }
      // Electron 主进程退出/被杀时钩子不能残留
      if (_mainPid > 0) {
        try {
          var mp = System.Diagnostics.Process.GetProcessById((int)_mainPid);
          if (mp.HasExited) Application.Exit();
        } catch { Application.Exit(); }
      }
    };
    timer.Start();

    // EVENT_SYSTEM_FOREGROUND = 0x0003：用户切到 Excel 时上报一次
    _foreProc = delegate(IntPtr hHook, uint ev, IntPtr hwnd, int idObject, int idChild, uint tid, uint t) {
      if (idObject == 0 && idChild == 0) OnForegroundChanged(hwnd);
    };
    try {
      _foreHook = SetWinEventHook(0x0003, 0x0003, IntPtr.Zero, _foreProc, 0, 0, 0);
    } catch { _foreHook = IntPtr.Zero; }
    // 钩子启动前 Excel 已在前台时，补报一次当前活动窗口
    try { OnForegroundChanged(GetForegroundWindow()); } catch {}

    Application.Run();
    timer.Stop();
    if (_foreHook != IntPtr.Zero) UnhookWinEvent(_foreHook);
    if (_hook != IntPtr.Zero) UnhookWindowsHookEx(_hook);
  }
}
'@

[CinsideMiniNativeHost]::Run($ChromePid, $MainPid)
