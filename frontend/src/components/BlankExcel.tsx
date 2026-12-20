import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Plus, Trash2 } from "lucide-react";

interface Props {
  onClose?: () => void;
}

const ROW_H = 28;
const COL_W = 100;
const HEADER_H = 30;

/** 列性质标记：录入列 / 审查列 */
type ColMark = "entry" | "review";
const MARK_KEY = "cinside-blank-excel-col-marks";

/** 空白可编辑表格：非受控 input，输入不触发重渲染，导出时从 DOM 读取数据 */
export default function BlankExcel({ onClose }: Props) {
  const [colCount, setColCount] = useState(6);
  const [rowCount, setRowCount] = useState(20);
  const [colNames, setColNames] = useState<string[]>(["列1", "列2", "列3", "列4", "列5", "列6"]);
  const [editingHeader, setEditingHeader] = useState<number | null>(null);
  // 按列名记录列性质（录入 / 审查），重命名时跟着迁移
  const [colMarks, setColMarks] = useState<Record<string, ColMark>>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(MARK_KEY) || "{}");
      return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    } catch {
      return {};
    }
  });
  // 列头右键菜单
  const [ctxMenu, setCtxMenu] = useState<{ ci: number; x: number; y: number } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  // 版本号：每次增删行列时 +1，强制 input 重新挂载以同步 defaultValue
  const structureVersion = useRef(0);
  const [, forceTick] = useState(0);

  // 从 DOM 读取所有单元格数据（导出时调用）
  const readData = useCallback((): string[][] => {
    const table = tableRef.current;
    if (!table) return [];
    const trs = table.querySelectorAll("tbody tr");
    const data: string[][] = [];
    trs.forEach((tr) => {
      const inputs = tr.querySelectorAll("input[data-cell]");
      const row: string[] = [];
      inputs.forEach((inp) => row.push((inp as HTMLInputElement).value));
      data.push(row);
    });
    return data;
  }, []);

  // 根据容器尺寸自动补充行列
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ensureFill = () => {
      const h = el.clientHeight;
      const w = el.clientWidth;
      const needRows = Math.max(20, Math.ceil((h - HEADER_H) / ROW_H) + 2);
      const needCols = Math.max(6, Math.ceil(w / COL_W) + 1);
      if (needRows > rowCount) setRowCount(needRows);
      if (needCols > colCount) {
        setColCount(needCols);
        setColNames((prev) => {
          const add = needCols - prev.length;
          return add > 0 ? [...prev, ...Array.from({ length: add }, (_, i) => `列${prev.length + i + 1}`)] : prev;
        });
      }
    };
    ensureFill();
    const ro = new ResizeObserver(ensureFill);
    ro.observe(el);
    return () => ro.disconnect();
  }, [rowCount, colCount]);

  const addCol = () => {
    setColCount((c) => c + 1);
    setColNames((prev) => [...prev, `列${prev.length + 1}`]);
    structureVersion.current++;
    forceTick((t) => t + 1);
  };

  const delCol = (idx: number) => {
    if (colCount <= 1) return;
    const removed = colNames[idx];
    setColMarks((prev) => {
      if (!removed || !prev[removed]) return prev;
      const next = { ...prev };
      delete next[removed];
      return next;
    });
    setColCount((c) => c - 1);
    setColNames((prev) => prev.filter((_, i) => i !== idx));
    structureVersion.current++;
    forceTick((t) => t + 1);
  };

  const addRow = () => {
    setRowCount((r) => r + 1);
    structureVersion.current++;
    forceTick((t) => t + 1);
  };

  const delRow = (idx: number) => {
    if (rowCount <= 1) return;
    setRowCount((r) => r - 1);
    structureVersion.current++;
    forceTick((t) => t + 1);
  };

  const setColName = (idx: number, name: string) => {
    const prevName = colNames[idx];
    setColNames((prev) => {
      const next = [...prev];
      next[idx] = name;
      return next;
    });
    // 列性质按列名存，重命名时同步迁移，避免标记丢失
    if (prevName && prevName !== name) {
      setColMarks((prev) => {
        if (!prev[prevName]) return prev;
        const next = { ...prev };
        next[name] = next[prevName];
        delete next[prevName];
        return next;
      });
    }
  };

  // 列性质标记持久化：重开空白表格时仍能看到哪些列是录入 / 审查
  useEffect(() => {
    try { localStorage.setItem(MARK_KEY, JSON.stringify(colMarks)); } catch { /* 忽略隐私模式写入失败 */ }
  }, [colMarks]);

  const applyColMark = (ci: number, mark: ColMark | null) => {
    const name = colNames[ci];
    if (!name) return;
    setColMarks((prev) => {
      const next = { ...prev };
      if (mark) next[name] = mark;
      else delete next[name];
      return next;
    });
    setCtxMenu(null);
  };

  const exportCsv = () => {
    const data = readData();
    const lines: string[] = [];
    lines.push(colNames.map((c) => `"${c.replace(/"/g, '""')}"`).join(","));
    for (const row of data) {
      if (row.some((v) => v.trim())) {
        lines.push(row.map((v) => `"${v.replace(/"/g, '""')}"`).join(","));
      }
    }
    const csv = "\uFEFF" + lines.join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `空白表格_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  // 用 version 作为 key 前缀，增删行列时强制重新挂载 input
  const vKey = structureVersion.current;

  return (
    <div className="flex h-full flex-col overflow-hidden bg-white">
      {/* 工具栏 */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-slate-200/60 px-2 py-1">
        <button onClick={addCol} className="flex items-center gap-0.5 rounded-md bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600 transition-all hover:bg-slate-200" title="添加列">
          <Plus className="h-3 w-3" /> 列
        </button>
        <button onClick={addRow} className="flex items-center gap-0.5 rounded-md bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600 transition-all hover:bg-slate-200" title="添加行">
          <Plus className="h-3 w-3" /> 行
        </button>
        <div className="mx-0.5 h-4 w-px bg-slate-200" />
        <button onClick={exportCsv} className="flex items-center gap-0.5 rounded-md bg-emerald-500 px-2 py-0.5 text-[10px] font-medium text-white transition-all hover:bg-emerald-600" title="导出 CSV">
          <Download className="h-3 w-3" /> 导出
        </button>
        {onClose && (
          <button onClick={onClose} className="ml-auto rounded-md p-0.5 text-slate-400 transition-all hover:bg-rose-50 hover:text-rose-500" title="关闭空白表格">
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {/* 表格 */}
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto">
        <table ref={tableRef} className="w-full border-collapse table-fixed text-[11px]">
          <colgroup>
            <col style={{ width: 36 }} />
            {Array.from({ length: colCount }, (_, ci) => (
              <col key={ci} />
            ))}
          </colgroup>
          <thead className="sticky top-0 z-10">
            <tr>
              <th className="sticky left-0 z-20 border border-slate-200 bg-slate-100 px-1 py-0.5 text-center text-[9px] font-normal text-slate-400">#</th>
              {colNames.slice(0, colCount).map((col, ci) => {
                const mark = colMarks[col];
                return (
                  <th
                    key={ci}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setCtxMenu({ ci, x: e.clientX, y: e.clientY });
                    }}
                    className={[
                      "group relative border px-1 py-0.5",
                      mark === "entry"
                        ? "border-brand-300 bg-brand-50"
                        : mark === "review"
                        ? "border-amber-300 bg-amber-50"
                        : "border-slate-200 bg-slate-100",
                    ].join(" ")}
                    style={{ height: HEADER_H }}
                    title={
                      mark === "entry"
                        ? "已标记为录入列 · 右键可修改"
                        : mark === "review"
                        ? "已标记为审查列 · 右键可修改"
                        : "右键设置列性质（录入 / 审查）"
                    }
                  >
                    {editingHeader === ci ? (
                      <input
                        autoFocus
                        value={col}
                        onChange={(e) => setColName(ci, e.target.value)}
                        onBlur={() => setEditingHeader(null)}
                        onKeyDown={(e) => { if (e.key === "Enter" || e.key === "Escape") setEditingHeader(null); }}
                        className="w-full bg-transparent text-center text-[11px] font-semibold text-slate-700 outline-none ring-1 ring-emerald-300"
                      />
                    ) : (
                      <div onClick={() => setEditingHeader(ci)} className="flex cursor-text items-center justify-center gap-1 truncate font-semibold text-slate-700" title="点击编辑列名">
                        {mark && (
                          <span
                            className={[
                              "shrink-0 rounded px-1 text-[9px] font-bold leading-[14px]",
                              mark === "entry" ? "bg-brand-100 text-brand-700" : "bg-amber-100 text-amber-700",
                            ].join(" ")}
                          >
                            {mark === "entry" ? "录入" : "审查"}
                          </span>
                        )}
                        <span className="truncate">{col}</span>
                      </div>
                    )}
                    {colCount > 1 && (
                      <button onClick={() => delCol(ci)} className="absolute -top-0.5 -right-0.5 hidden h-3.5 w-3.5 items-center justify-center rounded-full bg-rose-400 text-white group-hover:flex hover:bg-rose-500" title="删除列">
                        <span className="text-[8px] leading-none">×</span>
                      </button>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: rowCount }, (_, ri) => (
              <tr key={`${vKey}-${ri}`} className="group/hover" style={{ height: ROW_H }}>
                <td className="sticky left-0 z-10 border border-slate-200 bg-slate-50 px-1 py-0.5 text-center text-[9px] text-slate-400">
                  <div className="flex items-center justify-center gap-0.5">
                    {ri + 1}
                    {rowCount > 1 && (
                      <button onClick={() => delRow(ri)} className="hidden h-3.5 w-3.5 items-center justify-center rounded-full text-rose-400 hover:bg-rose-100 hover:text-rose-600 group-hover/hover:flex" title="删除行">
                        <span className="text-[8px] leading-none">×</span>
                      </button>
                    )}
                  </div>
                </td>
                {Array.from({ length: colCount }, (_, ci) => (
                  <td key={`${vKey}-${ri}-${ci}`} className="border border-slate-200 p-0">
                    <input
                      data-cell
                      type="text"
                      defaultValue=""
                      className="h-full w-full bg-transparent px-1.5 py-0.5 text-[11px] text-slate-700 outline-none focus:bg-emerald-50/50 focus:ring-1 focus:ring-inset focus:ring-emerald-300"
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* 底部状态条 */}
      <div className="flex shrink-0 items-center justify-between border-t border-slate-200/60 px-2 py-0.5 text-[10px] text-slate-400">
        <span>{rowCount} 行</span>
        <span>{colCount} 列</span>
      </div>

      {/* 列头右键菜单：只标记列性质（录入 / 审查），不新增步骤 */}
      {ctxMenu && (
        <>
          <div
            className="fixed inset-0 z-40"
            onClick={() => setCtxMenu(null)}
            onContextMenu={(e) => { e.preventDefault(); setCtxMenu(null); }}
          />
          <div
            className="fixed z-50 w-36 overflow-hidden rounded-lg border border-slate-200 bg-white py-1 shadow-xl"
            style={{
              left: Math.min(ctxMenu.x, Math.max(8, (window.innerWidth || 1200) - 152)),
              top: Math.min(ctxMenu.y, Math.max(8, (window.innerHeight || 800) - 116)),
            }}
          >
            <div className="px-2.5 py-1 text-[10px] text-slate-400">
              「{(colNames[ctxMenu.ci] || "").slice(0, 8)}」列
            </div>
            {([
              { mark: "entry" as ColMark, label: "标记为录入列", dot: "bg-brand-500" },
              { mark: "review" as ColMark, label: "标记为审查列", dot: "bg-amber-500" },
              { mark: null, label: "清除标记", dot: "bg-slate-300" },
            ]).map((item) => {
              const active = item.mark ? colMarks[colNames[ctxMenu.ci]] === item.mark : !colMarks[colNames[ctxMenu.ci]];
              return (
                <button
                  key={item.label}
                  onClick={() => applyColMark(ctxMenu.ci, item.mark)}
                  className={[
                    "flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[11px] transition-all",
                    active ? "font-semibold text-slate-700" : "text-slate-600",
                    "hover:bg-slate-50",
                  ].join(" ")}
                >
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${item.dot}`} />
                  {item.label}
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
