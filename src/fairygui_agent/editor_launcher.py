"""按平台唤醒或打开 FairyGUI Editor。"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

EDITOR_ENV = "FAIRYGUI_EDITOR_PATH"
LEGACY_EDITOR_ENV = "FAIRYGUI_EDITOR_APP"


class EditorLauncher:
    """封装编辑器路径解析与平台差异。"""

    def __init__(self, editor_path: str | None = None) -> None:
        configured = editor_path or os.environ.get(EDITOR_ENV) or os.environ.get(LEGACY_EDITOR_ENV)
        self.editor_path = Path(configured).expanduser() if configured else self._find_default_editor()

    @staticmethod
    def _find_default_editor() -> Path | None:
        if sys.platform == "darwin":
            candidates = [
                Path("/Applications/FairyGUI-Editor.app"),
                Path.home() / "Applications" / "FairyGUI-Editor.app",
                Path.home() / "Downloads" / "FairyGUI-Editor.app",
            ]
            return next((path for path in candidates if path.exists()), None)
        return None

    def _wake_windows(self, project_file: Path, status: dict | None) -> bool:
        """返回是否已有实例。即使 Windows 拒绝切前台，也不能再次启动。"""
        import win32api
        import win32con
        import win32gui
        import win32process
        import winerror

        def is_editor(pid: int) -> bool:
            try:
                process = win32api.OpenProcess(win32con.PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
                image = Path(win32process.GetModuleFileNameEx(process, 0))
                return image.name.lower() == "fairygui-editor.exe" or image == self.editor_path
            except win32api.error as error:
                # 已退出的 PID 可重新启动。权限不足时保守处理，避免多开。
                return error.winerror == winerror.ERROR_ACCESS_DENIED

        project = (status or {}).get("project")
        pid = (status or {}).get("editorPid")
        base = project.get("basePath") if isinstance(project, dict) else None
        if not isinstance(base, str) or Path(base) != project_file.parent:
            pid = None
        elif type(pid) is not int or not 0 < pid <= 0xFFFFFFFF or not is_editor(pid):
            pid = None

        # ponytail: 旧插件没有 PID，只能按可执行文件和工程窗口名匹配，同名工程需升级插件。
        title = None if pid else project_file.stem
        hwnd = 0
        try:
            while hwnd := win32gui.FindWindowEx(0, hwnd, "UnityWndClass", title):
                owner = win32process.GetWindowThreadProcessId(hwnd)[1]
                if (pid and owner != pid) or (not pid and not is_editor(owner)):
                    continue
                if win32gui.IsIconic(hwnd):
                    win32gui.PostMessage(hwnd, win32con.WM_SYSCOMMAND, win32con.SC_RESTORE, 0)
                win32gui.SetForegroundWindow(hwnd)
                return True
        except win32gui.error:
            return True
        return pid is not None

    def wake(self, project_file: Path, *, open_project: bool = False, status: dict | None = None) -> bool:
        """尽力激活编辑器；失败不直接中断，后续由心跳给出准确错误。"""

        try:
            if sys.platform == "darwin":
                command = ["open"]
                if self.editor_path and self.editor_path.exists():
                    command.extend(["-a", str(self.editor_path)])
                    if open_project:
                        command.append(str(project_file))
                elif open_project:
                    command.append(str(project_file))
                else:
                    command.extend(["-a", "FairyGUI-Editor"])
                subprocess.run(
                    command,
                    check=False,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                return True

            if sys.platform == "win32":
                if self._wake_windows(project_file, status):
                    return True
                if not open_project:
                    return False
                if self.editor_path and self.editor_path.is_file():
                    subprocess.Popen(
                        [str(self.editor_path), str(project_file)],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                    return True
                if hasattr(os, "startfile"):
                    os.startfile(str(project_file))  # type: ignore[attr-defined]
                    return True
        except OSError:
            return False

        return False
