import { Choice } from "./Choice";
import { useEffect, useRef, useState } from "react";
import { getJson, postJson } from "../api/client";
import { useApp } from "../store";
import type { AppState, SessionBrief } from "../types";
import { Modal } from "./Modal";
import { IconAlert } from "./Icons";

interface NewSessionModalProps {
  focusStudent?: boolean;
  projectId?: string;
  participant?: { identity?: string; alias: string; group: string | null; task: string; take: number };
  defaultProject: string;
  sessions: SessionBrief[];
  onClose: () => void;
  onCreated: (next: AppState) => void;
}

export function NewSessionModal({ defaultProject, sessions, onClose, onCreated, focusStudent, projectId, participant }: NewSessionModalProps) {
  const { applyState, toast } = useApp();
  const projectInput = useRef<HTMLInputElement>(null);
  const studentInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    (focusStudent || projectId ? studentInput : projectInput).current?.focus();
  }, [focusStudent]);
  const initProject = defaultProject.trim();
  const [project, setProject] = useState(initProject);
  const [task,setTask]=useState(participant?.task || "主体任务");
  const [take,setTake]=useState(participant?.take || 1);
  const [student, setStudent] = useState(participant?.alias || "");
  const [group, setGroup] = useState(participant?.group || "");
  const [researcher, setResearcher] = useState("A");
  const [error, setError] = useState<string | null>(null);
  const [books, setBooks] = useState<{book_version:string;version_no:number;name?:string}[]>([]);
  const [book, setBook] = useState("");
  useEffect(() => {
    if (!projectId) return;
    let current = true;
    getJson<{books:typeof books}>("/api/v1/projects/"+encodeURIComponent(projectId)+"/catalog")
      .then(data => {
        if (!current) return;
        setBooks(data.books);
        if (data.books.length===1) setBook(data.books[0].book_version);
      }).catch(e => {if (current) setError(e.message)});
    return () => {current=false};
  }, [projectId]);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const dirty = task!==(participant?.task || "主体任务")||take!==(participant?.take || 1)||project !== initProject || student !== (participant?.alias || "") || group !== (participant?.group || "") || researcher !== "A";

  const submit = async () => {
    if (submittingRef.current) return;
    setError(null);
    const p = project.trim();
    const s = student.trim();
    const r = researcher.trim();
    if (!p) {
      setError("请填写项目名称。");
      return;
    }
    if (!s) {
      setError("请填写学生编号（例如 S01），不要填写真实姓名或学号。");
      return;
    }
    if (!r) {
      setError("请填写研究者代号（例如 A）。");
      return;
    }
    if (p.length > 80 || s.length > 40) {
      setError("项目名称或学生编号过长，请精简。");
      return;
    }
    if(!task.trim()||!Number.isInteger(take)||take<1){
      setError("请填写任务和有效的录制次序。");return;
    }
    if(sessions.some(x=>x.project===p && x.student===s && x.task===task.trim() && x.take_no===take)){
      setError("本次录制已存在，可直接打开会话或调整录制次序。");return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const next = await postJson("/api/new", { project: p, project_id: projectId, book_version: book || undefined, group_name: group.trim(), student: s, task:task.trim(), take_no:take, reviewer_id: r });
      applyState(next);
      toast(`已新建会话 ${p} / ${s}`);
      onCreated(next);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "新建会话失败，请重试。");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title={participant ? "添加录制" : projectId ? "添加学生" : "新建项目 / 会话"}
      onClose={onClose}
      dirty={dirty}
      dirtyMessage="新建会话的填写尚未保存，关闭将丢失。"
      busy={submitting}
      width={520}
      footer={
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void submit()} disabled={submitting}>
            {submitting ? "正在创建…" : "保存并导入材料"}
          </button>
        </div>
      }
    >
      <label className="field">
        <span className="field-label">项目名称</span>
        <input
          className="input"
          readOnly={!!projectId}
          value={project}
          onChange={(e) => setProject(e.target.value)}
          placeholder="例如：期末学习管家"
          disabled={submitting}
          ref={projectInput}
        />
      </label>
      {books.length>0 && <label className="field">
        <span className="field-label">本项目编码体系</span>
        <Choice className="input" disabled={submitting} value={book} onChange={nextValue=>setBook(nextValue)}>
          <option value="">稍后选择</option>
          {books.map(b=><option key={b.book_version} value={b.book_version}>v{b.version_no} {b.name}</option>)}
        </Choice>
      </label>}
      <div className="x-options">
        <label>实验任务<input className="input" value={task} maxLength={100} disabled={submitting} onChange={e=>setTask(e.target.value)}/></label>
        <label>第<input className="input" type="number" min="1" value={take} onChange={e=>setTake(+e.target.value)} disabled={submitting}/>次录制</label>
      </div>
      <label className="field">
        <span className="field-label">学生编号{participant ? (participant.identity && ` · ${participant.identity}`) : "（请勿填写姓名或学号）"}</span>
        <input
          className="input"
          readOnly={!!participant}
          value={student}
          ref={studentInput}
          onChange={(e) => setStudent(e.target.value)}
          placeholder="例如：S002"
          disabled={submitting}
        />
      </label>
      <label className="field">
        <span className="field-label">分组（选填）</span>
        <input className="input" value={group} readOnly={!!participant} disabled={submitting}
          placeholder="例如：实验组" maxLength={40} onChange={e => setGroup(e.target.value)} />
      </label>
      <label className="field">
        <span className="field-label">研究者代号</span>
        <input
          className="input"
          value={researcher}
          onChange={(e) => setResearcher(e.target.value)}
          placeholder="A"
          disabled={submitting}
        />
        <span className="field-hint">代号会写入修订记录。</span>
      </label>
      {error ? (
        <div className="inline-error" role="alert">
          <IconAlert size={16} />
          <span>{error}</span>
        </div>
      ) : null}
    </Modal>
  );
}
