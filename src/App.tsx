import { useEffect, useState, useCallback, useRef, useMemo } from "react";
import {
  Repeat,
  Archive as ArchiveIcon,
  Plus,
  Download,
  Search,
  CircleCheck,
  CloudUpload,
} from "lucide-react";
import { QuadrantGrid } from "@/components/QuadrantGrid";
import { AddTaskDialog } from "@/components/AddTaskDialog";
import { ArchiveDialog } from "@/components/ArchiveDialog";
import { TemplateDialog } from "@/components/TemplateDialog";
import { useTaskStore } from "@/stores/task-store";
import { useTemplateStore } from "@/stores/template-store";
import { generateInstances } from "@/lib/utils/recurring";
import { format, isToday, isYesterday } from "date-fns";
import {
  exportData,
  exportTasksCsv,
  importData,
} from "@/lib/utils/import-export";
import { putTemplate, requestPersistentStorage } from "@/lib/db/db";
import { toast } from "sonner";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import type { Task, Quadrant } from "@/lib/types";
import { Input } from "@/components/ui/input";

/** 未备份标记在 localStorage 中的键：用于上次会话异常退出后，下次打开页面时补备份 */
const DIRTY_KEY = "gov-todo:backup-dirty";

/** 读取未备份标记；无记录或 localStorage 不可用时返回 false */
function readDirty(): boolean {
  try {
    return localStorage.getItem(DIRTY_KEY) === "1";
  } catch {
    return false;
  }
}

/** 记录未备份标记；localStorage 不可用时静默降级为仅本次会话生效 */
function writeDirty(value: boolean): void {
  try {
    if (value) localStorage.setItem(DIRTY_KEY, "1");
    else localStorage.removeItem(DIRTY_KEY);
  } catch {
    // 隐私模式等场景下写入失败，不影响备份本身
  }
}

/** 把备份时间格式化为"今天 10:30 / 昨天 10:30 / 12-04 10:30" */
function formatBackupTime(at: number): string {
  const date = new Date(at);
  if (isToday(date)) return `今天 ${format(date, "HH:mm")}`;
  if (isYesterday(date)) return `昨天 ${format(date, "HH:mm")}`;
  return format(date, "MM-dd HH:mm");
}

/** 上次成功备份时间在 localStorage 中的键 */
const LAST_BACKUP_KEY = "gov-todo:last-backup-at";

/** 读取上次成功备份时间；无记录或 localStorage 不可用时返回 0 */
function readLastBackupAt(): number {
  try {
    const value = Number(localStorage.getItem(LAST_BACKUP_KEY));
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

/** 记录上次成功备份时间；localStorage 不可用时静默降级为仅本次会话生效 */
function writeLastBackupAt(value: number): void {
  try {
    localStorage.setItem(LAST_BACKUP_KEY, String(value));
  } catch {
    // 隐私模式等场景下写入失败，不影响备份本身
  }
}

/** 应用入口 */
export default function App() {
  const { tasks, loading, load: loadTasks, add: addTask } = useTaskStore();
  const {
    templates,
    loading: templatesLoading,
    load: loadTemplates,
  } = useTemplateStore();

  const [addOpen, setAddOpen] = useState(false);
  const [addQuadrant, setAddQuadrant] = useState<Quadrant>(1);
  const [editTask, setEditTask] = useState<Task | null>(null);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [search, setSearch] = useState("");

  /** 按标题或描述实时过滤任务（用于四象限展示） */
  const filteredTasks = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return tasks;
    return tasks.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        (t.description ?? "").toLowerCase().includes(q)
    );
  }, [tasks, search]);

  const fileInputRef = useRef<HTMLInputElement>(null);

  /** 已处理过的模板签名，避免 effect 重复触发 */
  const generatedKeyRef = useRef<string>("");

  /** 存在尚未备份到下载目录的改动（初值来自上次会话） */
  const dirtyRef = useRef(readDirty());

  /** 顶栏备份状态：是否有未备份改动 */
  const [dirty, setDirty] = useState(() => readDirty());

  /** 顶栏备份状态：上次成功备份时间，0 表示从未备份 */
  const [lastBackupAt, setLastBackupAt] = useState<number>(() =>
    readLastBackupAt()
  );

  /** 标记存在未备份的改动（持久化，保证异常退出后下次打开能补备份） */
  const markDirty = useCallback(() => {
    dirtyRef.current = true;
    setDirty(true);
    writeDirty(true);
  }, []);

  /** 标记数据已备份到下载目录 */
  const markBackedUp = useCallback((at: number) => {
    dirtyRef.current = false;
    setDirty(false);
    writeDirty(false);
    setLastBackupAt(at);
    writeLastBackupAt(at);
  }, []);

  useEffect(() => {
    loadTasks();
    loadTemplates();
    // 申请持久化存储，降低 IndexedDB 被浏览器自动清理的概率
    void requestPersistentStorage();
  }, [loadTasks, loadTemplates]);

  /**
   * 自动备份：关闭/刷新/跳转页面前，若存在未备份的改动则导出一次 JSON；
   * 打开页面时同样检查一次，补上上次异常退出遗留的脏数据。
   * 用于抵御"用户清空浏览器数据"，因此必须落到下载目录，不能只存 IndexedDB。
   * 不做定时或切标签页触发，备份时机完全由用户刷新/关闭页面决定。
   */
  useEffect(() => {
    // 等初始加载完成再订阅，否则加载本身会被当成一次变更
    if (loading || templatesLoading) return;

    // 任务或模板集合被替换即视为一次变更
    const unsubTasks = useTaskStore.subscribe((s, p) => {
      if (s.tasks !== p.tasks) markDirty();
    });
    const unsubTemplates = useTemplateStore.subscribe((s, p) => {
      if (s.templates !== p.templates) markDirty();
    });

    /** 有脏数据则导出一次全量 JSON */
    const backupIfDirty = () => {
      if (!dirtyRef.current) return;
      exportData(
        useTaskStore.getState().tasks,
        useTemplateStore.getState().templates,
        "auto"
      );
      markBackedUp(Date.now());
    };

    /** 页面关闭/刷新/跳转前备份：用户看到"未备份"时手动刷新即可触发 */
    const handlePageHide = () => backupIfDirty();

    window.addEventListener("pagehide", handlePageHide);

    // 打开页面时补备份：上次会话被强杀或下载被拦截时会留下脏标记
    backupIfDirty();

    return () => {
      unsubTasks();
      unsubTemplates();
      window.removeEventListener("pagehide", handlePageHide);
    };
  }, [loading, templatesLoading, markDirty, markBackedUp]);

  /** 周期任务实例生成 */
  useEffect(() => {
    if (loading || templates.length === 0) return;

    // 模板集合未变化则不重复生成
    const key = templates
      .map((t) => `${t.id}:${t.enabled}:${t.nextGenerateAt}`)
      .join("|");
    if (key === generatedKeyRef.current) return;
    generatedKeyRef.current = key;

    const { instances, updatedTemplates } = generateInstances(templates);

    // 持久化更新后的模板（nextGenerateAt / lastGeneratedFor 变更）
    for (const tpl of updatedTemplates) {
      putTemplate(tpl).catch((e) => console.error("持久化模板失败", tpl.id, e));
    }

    // 从 store 直接读最新任务，避免把 tasks 放进依赖导致 effect 重跑
    const existing = useTaskStore.getState().tasks;
    let created = 0;

    for (const inst of instances) {
      const exists = existing.some(
        (t) => t.templateId === inst.templateId && t.deadline === inst.deadline
      );
      if (exists) continue;
      addTask({
        title: inst.title,
        description: inst.description,
        deadline: inst.deadline,
        quadrant: inst.quadrant,
        templateId: inst.templateId,
        silent: true,
      });
      created++;
    }

    if (created > 0) {
      toast.success(`已生成 ${created} 条周期任务`);
    }
  }, [loading, templates, addTask]);

  /** 打开新建弹窗（指定象限） */
  const openAdd = useCallback((quadrant: number) => {
    setEditTask(null);
    setAddQuadrant(quadrant as Quadrant);
    setAddOpen(true);
  }, []);

  /** 打开编辑弹窗 */
  const openEdit = useCallback((task: Task) => {
    setEditTask(task);
    setAddOpen(true);
  }, []);

  /** 新建/编辑弹窗关闭 */
  const handleDialogClose = useCallback((open: boolean) => {
    setAddOpen(open);
    if (!open) setEditTask(null);
  }, []);

  /** 导出数据（手动导出同样是有效备份） */
  const handleExport = useCallback(() => {
    const currentTasks = useTaskStore.getState().tasks;
    const currentTemplates = useTemplateStore.getState().templates;
    exportData(currentTasks, currentTemplates);
    markBackedUp(Date.now());
    toast.success("数据已导出");
  }, [markBackedUp]);

  /** 导出 CSV */
  const handleExportCsv = useCallback(() => {
    exportTasksCsv(useTaskStore.getState().tasks);
    toast.success("CSV 已导出");
  }, []);

  /** 导入数据 */
  const handleImport = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  /** 处理导入文件选择 */
  const handleFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;

      try {
        const text = await file.text();
        const result = await importData(text);
        await loadTasks();
        await loadTemplates();
        toast.success(
          `导入完成：${result.tasks} 条任务，${result.templates} 条模板`
        );
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : "导入失败，请检查文件"
        );
      }

      // 重置 input，允许重复导入同一文件
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    },
    [loadTasks, loadTemplates]
  );

  /** 顶栏备份状态：图标、文案与悬浮说明 */
  const backupStatus = useMemo(() => {
    if (dirty) {
      return {
        Icon: CloudUpload,
        iconClass: "text-warning",
        label: "未备份",
        hint: "有改动尚未备份到下载目录，刷新或关闭页面时会自动备份",
      };
    }
    if (!lastBackupAt) {
      return {
        Icon: CircleCheck,
        iconClass: "text-muted-foreground",
        label: "无需备份",
        hint: "当前没有待备份的改动",
      };
    }
    return {
      Icon: CircleCheck,
      iconClass: "text-emerald-600",
      label: `已备份 ${formatBackupTime(lastBackupAt)}`,
      hint: "数据已备份到下载目录",
    };
  }, [dirty, lastBackupAt]);

  if (loading) {
    return (
      <div className="min-h-screen bg-background flex flex-col items-center justify-center gap-6">
        <p className="stamp text-xs text-muted-foreground animate-pulse">
          LOADING
        </p>
      </div>
    );
  }

  return (
    <div className="h-screen flex flex-col bg-background text-foreground overflow-hidden">
      {/* 极简顶栏 */}
      <header className="flex items-center justify-between h-12 px-3 border-b-[3px] border-border shrink-0">
        <div className="flex items-center gap-3">
          <span className="editorial-numeral text-lg font-black uppercase tracking-tight">
            工作清单
          </span>
          <span
            title={backupStatus.hint}
            className={`hidden sm:inline-flex items-center gap-1.5 text-xs select-none ${
              dirty ? "text-foreground" : "text-muted-foreground"
            }`}
          >
            <backupStatus.Icon
              className={`h-3.5 w-3.5 shrink-0 ${backupStatus.iconClass}`}
              strokeWidth={2.5}
            />
            {backupStatus.label}
          </span>
        </div>
        <div className="flex items-center space-x-1.5">
          <div className="relative w-28 sm:w-32 md:w-36">
            <Input
              placeholder="搜索..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-8 pl-8 text-sm"
            />
            <Search className="absolute left-2.5 top-2 h-4 w-4 text-muted-foreground z-10 pointer-events-none" />
          </div>
          <button
            onClick={() => setArchiveOpen(true)}
            title="归档"
            aria-label="归档"
            className="h-8 w-8 flex items-center justify-center border-[3px] border-border bg-background text-foreground hover:bg-secondary hover:text-secondary-foreground"
          >
            <ArchiveIcon className="h-4 w-4" strokeWidth={2.5} />
          </button>
          <button
            onClick={() => setTemplateOpen(true)}
            title="周期任务"
            aria-label="周期任务"
            className="h-8 w-8 flex items-center justify-center border-[3px] border-border bg-background hover:bg-secondary hover:text-secondary-foreground"
          >
            <Repeat className="h-4 w-4" strokeWidth={2.5} />
          </button>
          {/* 导入/导出 */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                title="数据"
                aria-label="数据导入导出"
                className="h-8 w-8 flex items-center justify-center border-[3px] border-border bg-background hover:bg-secondary hover:text-secondary-foreground"
              >
                <Download className="h-4 w-4" strokeWidth={2.5} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="border-[3px] border-border"
            >
              <DropdownMenuItem onClick={handleExport}>
                导出 JSON
              </DropdownMenuItem>
              <DropdownMenuItem onClick={handleExportCsv}>
                导出 CSV
              </DropdownMenuItem>
              <DropdownMenuItem onClick={handleImport}>
                导入数据（仅 JSON）
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <button
            onClick={() => openAdd(1)}
            title="新建任务"
            aria-label="新建任务"
            className="h-8 px-3 flex items-center space-x-1.5 border-[3px] border-border bg-foreground text-background font-black uppercase text-xs tracking-wide hover:bg-secondary hover:text-secondary-foreground"
          >
            <Plus className="h-4 w-4" strokeWidth={3} />
            New
          </button>
        </div>
      </header>

      {/* 主内容：占满剩余屏幕 */}
      <main className="flex-1 min-h-0 p-2">
        <div className="h-full gazette-in">
          <QuadrantGrid
            tasks={filteredTasks}
            onEdit={openEdit}
            onAddToQuadrant={openAdd}
          />
        </div>
      </main>

      <AddTaskDialog
        open={addOpen}
        onOpenChange={handleDialogClose}
        editTask={editTask}
        defaultQuadrant={addQuadrant}
      />

      <ArchiveDialog
        open={archiveOpen}
        onOpenChange={setArchiveOpen}
        tasks={tasks}
      />

      <TemplateDialog open={templateOpen} onOpenChange={setTemplateOpen} />

      {/* 隐藏文件选择器，用于导入 */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".json"
        className="hidden"
        onChange={handleFileChange}
      />
    </div>
  );
}
