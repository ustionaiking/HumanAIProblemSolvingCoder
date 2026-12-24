import { createPortal } from "react-dom";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { IconRestore, IconTrash, IconX } from "./Icons";

interface ModalProps {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode | ((requestClose: () => void) => ReactNode);
  width?: number;
  /** 表单有未保存内容时，关闭前提示放弃 / 继续填写 */
  dirty?: boolean;
  dirtyMessage?: string;
  /** 阻止遮罩点击 / Esc 关闭（例如正在提交） */
  busy?: boolean;
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Modal({
  title,
  subtitle,
  onClose,
  children,
  footer,
  width = 520,
  dirty = false,
  dirtyMessage = "当前填写尚未保存，关闭后将丢失。",
  busy = false,
}: ModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);

  useEffect(()=>{
    if(!dirty&&!busy)return;
    const warn=(event:BeforeUnloadEvent)=>{event.preventDefault();event.returnValue=""};
    window.addEventListener("beforeunload",warn);
    return ()=>window.removeEventListener("beforeunload",warn);
  },[dirty,busy]);

  const requestClose = useCallback(() => {
    if (busy) return;
    if (dirty) setConfirmClose(true);
    else onClose();
  }, [busy, dirty, onClose]);

  // 打开时记录焦点并移入弹窗；关闭时恢复焦点
  useEffect(() => {
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const node = dialogRef.current;
    if (node) {
      const first = node.querySelector<HTMLElement>("button[data-initial-focus]:not([disabled])")
        ?? node.querySelector<HTMLElement>(FOCUSABLE);
      (first || node).focus({ preventScroll: true });
    }
    return () => {
      const prev = previousFocus.current;
      if (prev && document.contains(prev)) {
        prev.focus({ preventScroll: true });
      }
    };
  }, []);

  // Esc 关闭 + Tab 焦点循环
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if ((e.target as HTMLElement)?.closest?.('[role="combobox"][aria-expanded="true"]')) return;
        e.stopPropagation();
        if (confirmClose) setConfirmClose(false);
        else requestClose();
        return;
      }
      if (e.key === "Tab") {
        const node = dialogRef.current;
        if (!node) return;
        const items = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
          (el) => el.offsetParent !== null || el === document.activeElement,
        );
        if (items.length === 0) {
          e.preventDefault();
          node.focus();
          return;
        }
        const first = items[0];
        const last = items[items.length - 1];
        const active = document.activeElement;
        if (e.shiftKey && (active === first || active === node)) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [confirmClose, requestClose]);

  return (
    <div
      className="modal-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div
        className="modal-dialog"
        style={{ width }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="modal-title"
        tabIndex={-1}
        ref={dialogRef}
      >
        <div className="modal-head">
          <div>
            <h2 id="modal-title" className="modal-title">
              {title}
            </h2>
            {subtitle ? <p className="modal-sub">{subtitle}</p> : null}
          </div>
          <button type="button" className="icon-btn" aria-label="关闭弹窗" onClick={requestClose} disabled={busy}>
            <IconX size={18} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-foot">{typeof footer === "function" ? footer(requestClose) : footer}</div> : null}

        {confirmClose ? (
          <div className="modal-confirm" role="alertdialog" aria-label="放弃未保存的填写">
            <div className="modal-confirm-box">
              <p className="modal-confirm-text">{dirtyMessage}</p>
              <div className="modal-confirm-actions">
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setConfirmClose(false);
                    const node = dialogRef.current;
                    const first = node?.querySelector<HTMLElement>(FOCUSABLE);
                    (first || node)?.focus({ preventScroll: true });
                  }}
                >
                  继续填写
                </button>
                <button type="button" className="btn btn-danger-ghost" onClick={onClose}>
                  放弃填写
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}


export function RemoveTrigger({ label, text="删除", disabled, describedBy, onClick }: {
  label: string; text?: string; disabled?: boolean; describedBy?: string; onClick: () => void;
}) {
  return <button type="button" className="btn btn-sm btn-remove" disabled={disabled}
    aria-label={label} aria-describedby={describedBy} aria-haspopup="dialog" onClick={onClick}>
    <IconTrash size={16}/>{text}
  </button>;
}

export function DeleteButton({ title, text, detail, disabled, onDelete }: {
  title: string; text?: string; detail: string; disabled?: boolean; onDelete: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit() {
    if (busy) return;
    setBusy(true);
    try {
      await onDelete();
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "删除失败，请重试。");
    } finally {
      setBusy(false);
    }
  }
  return <>
    <RemoveTrigger label={title} text={text} disabled={disabled} onClick={() => { setError(""); setOpen(true); }}/>
    {open && createPortal(<Modal title={title} width={430} busy={busy} onClose={() => setOpen(false)}
      footer={<>
        <button className="btn" disabled={busy} onClick={() => setOpen(false)}>取消</button>
        <button className="btn btn-danger-ghost" disabled={busy} onClick={submit}>{busy ? "删除中…" : "确认删除"}</button>
      </>}>
      <p className="delete-detail">{detail}</p>
      {error && <p role="alert" className="inline-error">{error}</p>}
    </Modal>, document.body)}
  </>;
}

type BatchItem = { id: string; label: string; detail?: string };
type BatchProps<T extends BatchItem> = {
  title: string;
  hint: string;
  items: T[];
  disabled?: boolean;
  reason?: boolean;
  run: (item: T, note: string) => Promise<unknown>;
  refresh: () => void | Promise<unknown>;
};

// Freeze the visible candidates when the user opens the list. Never extend a selection on refresh.
export function BatchAction<T extends BatchItem>({title, hint, items, disabled, reason, run, refresh}: BatchProps<T>) {
  const [list, setList] = useState<T[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [step, setStep] = useState<"pick"|"confirm"|"run"|"done">("pick");
  const [note, setNote] = useState("");
  const [count, setCount] = useState(0);
  const [errors, setErrors] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const running = useRef(false);
  if (!list && !items.length) return null;
  const selected = list?.filter(item => picked.has(item.id)) ?? [];
  const keyword = query.trim().toLowerCase();
  const visible = (list ?? []).filter(item => !keyword ||
    (item.label + " " + (item.detail ?? "")).toLowerCase().includes(keyword));
  const allVisible = visible.length > 0 && visible.every(item => picked.has(item.id));
  const busy = step === "run";
  function close() {
    if (running.current) return;
    setList(null);
    if (step === "done") void refresh();
  }
  async function submit() {
    if (running.current || !selected.length || step !== "confirm") return;
    running.current = true;
    setStep("run");
    const failures: string[] = [];
    for (const [index,item] of selected.entries()) {
      try { await run(item, note.trim()); }
      catch (e) { failures.push(item.label + " · " + (e instanceof Error ? e.message : "操作失败")); }
      setCount(index + 1);
    }
    setErrors(failures);
    running.current = false;
    setStep("done");
  }
  return <>
    <button type="button" className="btn btn-sm" disabled={disabled || busy} onClick={()=>{
      setQuery(""); setPicked(new Set()); setNote(""); setStep("pick"); setCount(0); setErrors([]); setList(items);
    }}>{title.includes("删除") ? <IconTrash size={16}/> : title.includes("恢复") ? <IconRestore size={16}/> : null}{title}</button>
    {list && createPortal(<Modal title={title} subtitle={hint} busy={busy} onClose={close} width={540}
      footer={<>
        {!busy && <button type="button" className="btn" onClick={close}>{step==="done"?"完成":"取消"}</button>}
        {step==="pick" && <button type="button" className="btn btn-primary" disabled={!selected.length || (reason && !note.trim())}
          onClick={()=>setStep("confirm")}>核对所选项（{selected.length}）</button>}
        {step==="confirm" && <>
          <button type="button" className="btn" onClick={()=>setStep("pick")}>返回修改</button>
          <button type="button" className={title.includes("删除")?"btn btn-danger-ghost":"btn btn-primary"}
            onClick={submit}>确认{title}（{selected.length}）</button>
        </>}
      </>}>
      {step==="done" ? <div role="status">
        <strong>成功 {count-errors.length} 项 · 失败 {errors.length} 项</strong>
        {errors.map((msg,i)=><p className="inline-error" key={i}>{msg}</p>)}
      </div> : busy ? <p role="status">正在处理 {count} / {selected.length}，请勿关闭页面。</p> : <>
        {step==="pick" && <>
          {list.length > 8 && <input type="search" className="input batch-search" aria-label="搜索可选项"
            placeholder="搜索名称或说明" value={query} onChange={e=>setQuery(e.target.value)}/>}
          <div className="batch-head">
            <strong aria-live="polite">共选 {selected.length} / {list.length}{keyword && " · 匹配 "+visible.length}</strong>
            <button type="button" className="link-btn" disabled={!visible.length} onClick={()=>{
              const next = new Set(picked);
              for (const item of visible) {
                if (allVisible) next.delete(item.id); else next.add(item.id);
              }
              setPicked(next);
            }}>{keyword ? (allVisible ? "取消选中搜索结果" : "全选搜索结果") : (allVisible ? "取消全选" : "全选当前列表")}</button>
            {keyword && picked.size > 0 && <button type="button" className="link-btn" onClick={()=>setPicked(new Set())}>清空全部选择</button>}
          </div>
        </>}
        <div className="batch-list">
          {step==="pick" && !visible.length && <p className="muted-note">没有匹配项，请修改搜索内容。</p>}
          {(step==="pick" ? visible : selected).map(item=><label key={item.id}>
            {step==="pick" && <input type="checkbox" checked={picked.has(item.id)} onChange={e=>{
              const next=new Set(picked);
              if(e.target.checked) next.add(item.id); else next.delete(item.id);
              setPicked(next);
            }}/>}
            <span>{item.label}{item.detail && <small>{item.detail}</small>}</span>
          </label>)}
        </div>
        {reason && (step==="pick" ? <label className="field">共同原因（必填）
          <input className="input" maxLength={300} value={note} onChange={e=>setNote(e.target.value)}/></label> : <p>共同原因　{note}</p>)}
      </>}
    </Modal>, document.body)}
  </>;
}
