"""BridgeClient 队列超时语义测试（临时目录模拟插件响应，无需编辑器）。"""

from __future__ import annotations

import json
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import MagicMock, patch

from fairygui_agent import __version__
from fairygui_agent.bridge_client import REQUIRED_CAPABILITIES, BridgeClient, BridgeError
from fairygui_agent.editor_launcher import EditorLauncher
from fairygui_agent.project_locator import ProjectLocator


def _write_fresh_status(
    queue_root: Path,
    *,
    bridge_version: str | None = __version__,
    capabilities: list[str] | None = None,
) -> None:
    status: dict[str, object] = {
        "online": True,
        "protocolVersion": "1.0",
        "capabilities": sorted(REQUIRED_CAPABILITIES) if capabilities is None else capabilities,
        "timestamp": datetime.now(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z"),
    }
    if bridge_version is not None:
        status["bridgeVersion"] = bridge_version
    (queue_root / "status.json").write_text(json.dumps(status), encoding="utf-8")


def _make_client(
    root: Path,
    *,
    bridge_version: str | None = __version__,
    capabilities: list[str] | None = None,
) -> BridgeClient:
    project_file = root / "FairyGUI.fairy"
    project_file.write_text("{}", encoding="utf-8")
    queue_root = root / ".agent"
    (queue_root / "requests").mkdir(parents=True)
    (queue_root / "responses").mkdir(parents=True)
    _write_fresh_status(queue_root, bridge_version=bridge_version, capabilities=capabilities)
    return BridgeClient(
        ProjectLocator(str(project_file)),
        MagicMock(),
        timeout=0.1,
        heartbeat_max_age=15.0,
        timeout_grace=0.3,
    )


class TestBridgeClientTimeout(unittest.TestCase):
    def test_windows_wake_never_relaunches_a_stalled_editor(self) -> None:
        gui, processes = MagicMock(error=OSError), MagicMock()
        processes.GetModuleFileNameEx.return_value = "FairyGUI-Editor.exe"
        processes.GetWindowThreadProcessId.return_value = (1, 42)
        gui.FindWindowEx.side_effect = [123, 123, 0, 0, 0]
        gui.SetForegroundWindow.side_effect = OSError("foreground denied")
        project = Path("sample.fairy").resolve()
        status = {"project": {"basePath": str(project.parent)}, "editorPid": 42}
        launcher = EditorLauncher(__file__)
        with (
            patch("sys.platform", "win32"),
            patch.dict("sys.modules", win32gui=gui, win32process=processes,
                       win32api=MagicMock(), win32con=MagicMock(), winerror=MagicMock()),
            patch("subprocess.Popen") as start,
            patch("os.startfile", create=True) as startfile,
        ):
            self.assertTrue(launcher.wake(project, status=status, open_project=True))
            gui.PostMessage.assert_called_once()
            self.assertTrue(launcher.wake(project, open_project=True))  # 旧插件
            self.assertTrue(launcher.wake(project, status=status, open_project=True))  # 暂无窗口
            self.assertFalse(launcher.wake(project))  # 等待响应时不能启动空白编辑器
            start.assert_not_called()
            startfile.assert_not_called()
            processes.GetModuleFileNameEx.return_value = "other.exe"  # PID 已被复用
            self.assertTrue(launcher.wake(project, status=status, open_project=True))
            self.assertEqual(start.call_args.args[0], [__file__, str(project)])

    def test_timeout_cleans_unclaimed_request_and_warns(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            client = _make_client(root)
            with self.assertRaisesRegex(TimeoutError, "重复执行"):
                client.call("ping")
            self.assertEqual(list((root / ".agent" / "requests").glob("*.json")), [])

    def test_late_response_within_grace_is_accepted(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            client = _make_client(root)

            def late_plugin() -> None:
                requests_dir = root / ".agent" / "requests"
                files: list[Path] = []
                deadline = time.monotonic() + 2.0
                while time.monotonic() < deadline:
                    files = list(requests_dir.glob("*.json"))
                    if files:
                        break
                    time.sleep(0.01)
                if not files:
                    return
                time.sleep(0.2)  # 主循环 0.1s 已超时，宽限期内送达的响应仍有效
                request = json.loads(files[0].read_text(encoding="utf-8"))
                response = {
                    "id": request["id"],
                    "ok": True,
                    "action": request["action"],
                    "result": {"late": True},
                }
                (root / ".agent" / "responses" / f"{request['id']}.json").write_text(
                    json.dumps(response), encoding="utf-8"
                )

            thread = threading.Thread(target=late_plugin)
            thread.start()
            try:
                result = client.call("ping")
            finally:
                thread.join()
            self.assertEqual(result, {"late": True})


    def test_branch_actions_require_the_branch_capability(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            client = _make_client(root)
            with self.assertRaisesRegex(BridgeError, r"分支管理.*0\.8\.18"):
                client.call("list_branches")
            self.assertEqual(list((root / ".agent" / "requests").glob("*.json")), [])

    def test_audit_actions_require_the_audit_capability(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            client = _make_client(root)
            with self.assertRaisesRegex(BridgeError, r"资源审计.*0\.8\.19"):
                client.call("find_unused")
            self.assertEqual(list((root / ".agent" / "requests").glob("*.json")), [])

    def test_package_item_actions_require_capability(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            client = _make_client(root)
            with self.assertRaisesRegex(BridgeError, r"包资源管理.*0\.8\.22"):
                client.call("delete_package_item")
            self.assertEqual(list((root / ".agent" / "requests").glob("*.json")), [])

    def test_insert_text_rejects_old_or_unknown_plugin_versions_before_writing_request(self) -> None:
        caps = sorted(REQUIRED_CAPABILITIES | {"insert_text"})
        for bad_version in ("0.8.23", "0.8.26", None, "invalid"):
            with self.subTest(bridge_version=bad_version), tempfile.TemporaryDirectory() as temp_dir:
                root = Path(temp_dir)
                client = _make_client(root, bridge_version=bad_version, capabilities=caps)
                with self.assertRaisesRegex(BridgeError, r"0\.8\.27.*update --apply"):
                    client.call("insert_text", {"text": "Hello"})
                self.assertEqual(list((root / ".agent" / "requests").glob("*.json")), [])

    def test_insert_text_rejects_missing_capability_even_on_new_version(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            client = _make_client(root, bridge_version=__version__)
            with self.assertRaisesRegex(BridgeError, r"insert_text.*0\.8\.27"):
                client.call("insert_text", {"text": "Hello"})
            self.assertEqual(list((root / ".agent" / "requests").glob("*.json")), [])

    def test_insert_text_allows_safe_plugin_version(self) -> None:
        caps = sorted(REQUIRED_CAPABILITIES | {"insert_text"})
        for safe_version in ("0.8.27", __version__):
            with self.subTest(bridge_version=safe_version), tempfile.TemporaryDirectory() as temp_dir:
                root = Path(temp_dir)
                client = _make_client(root, bridge_version=safe_version, capabilities=caps)

                def respond() -> None:
                    requests_dir = root / ".agent" / "requests"
                    deadline = time.monotonic() + 2.0
                    files: list[Path] = []
                    while time.monotonic() < deadline:
                        files = list(requests_dir.glob("*.json"))
                        if files:
                            break
                        time.sleep(0.01)
                    if not files:
                        return
                    req = json.loads(files[0].read_text(encoding="utf-8"))
                    (root / ".agent" / "responses" / f"{req['id']}.json").write_text(
                        json.dumps({"id": req["id"], "ok": True, "action": req["action"], "result": {"inserted": {"id": "n1"}}}),
                        encoding="utf-8",
                    )

                thread = threading.Thread(target=respond)
                thread.start()
                try:
                    result = client.call("insert_text", {"text": "Safe"})
                finally:
                    thread.join()
                self.assertEqual(result, {"inserted": {"id": "n1"}})


if __name__ == "__main__":
    unittest.main()
