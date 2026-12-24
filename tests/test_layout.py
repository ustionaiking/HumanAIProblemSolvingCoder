"""行迹根目录检查。只报告问题，不删除或移动文件。"""
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]
FILES = {"AGENTS.md", "README.md", "main.py", "启动行迹.command"}
FOLDERS = {"frontend", "backend", "tests", "docs", "scripts"}
LOCAL_FILES = {".DS_Store", ".gitignore", "xingji.env", ".env"}
LOCAL_FOLDERS = {
    "data", "测试材料", "实验视频", "release", ".venv", ".idea", ".vscode",
    ".xingji-before-layout", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
}

def problems(root):
    entries = {p.name: p for p in root.iterdir()}
    issues = [f"缺少 {name}" for name in sorted((FILES | FOLDERS) - entries.keys())]
    for name, path in sorted(entries.items()):
        if name == ".git":  # 普通仓库或 Git worktree
            continue
        if name in FILES | LOCAL_FILES:
            if not path.is_file() or (name in FILES and path.is_symlink()):
                issues.append(f"应为文件 {name}")
        elif name in FOLDERS | LOCAL_FOLDERS:
            if not path.is_dir() or (name in FOLDERS and path.is_symlink()):
                issues.append(f"应为目录 {name}")
        else:
            issues.append(f"根目录未约定 {name}")
    return issues

class LayoutTests(unittest.TestCase):
    def test_project_root(self):
        issues = problems(ROOT)
        if issues:
            self.fail("\n" + "\n".join(issues) + "\n请按 AGENTS.md 核对用途和位置。未改动任何文件。")

if __name__ == "__main__":
    unittest.main()
