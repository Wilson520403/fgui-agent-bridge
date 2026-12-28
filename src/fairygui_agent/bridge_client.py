"""FairyGUI Editor JSON 文件队列客户端。"""

from __future__ import annotations

import json
import os
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

from . import PROTOCOL_VERSION, __version__
from .editor_launcher import EditorLauncher
from .project_locator import ProjectContext, ProjectLocator

REQUIRED_CAPABILITIES = frozenset(
    {
        "ping",
        "get_project",
        "list_packages",
        "list_items",
        "open_document",
        "create_component",
        "import_image",
        "import_font",
        "create_button",
        "get_active_document",
        "get_tree",
        "select_object",
        "set_property",
        "insert_object",
        "remove_object",
        "save_document",
        "save_all",
        "get_publish_settings",
        "analyze_atlas_fit",
        "publish",
        "get_history",
        "discard_document",
        "undo",
        "redo",
        "verify_document",
        "replace_object_resource",
        "get_text_style",
        "set_text_style",
    }
)

DOCUMENT_PRIMITIVE_CAPABILITIES = frozenset({"create_group", "duplicate_object", "adjust_depth"})
PRIMITIVE_CREATION_CAPABILITIES = frozenset({"insert_loader", "insert_list"})
LIST_ITEMS_CAPABILITIES = frozenset({"get_list_items", "set_list_items"})

ANIMATION_CAPABILITIES = frozenset(
    {
        "import_sound",
        "create_movieclip",
        "get_movieclip",
        "update_movieclip",
        "remove_movieclip",
        "list_transitions",
        "get_transition",
        "upsert_transition",
        "remove_transition",
        "add_transition_item",
        "update_transition_item",
        "remove_transition_item",
        "preview_animation",
    }
)

# Phase 8 / P8-3 (0.8.15)：Transition 只读校验。单独登记以便缺失提示给出正确的最低版本，
# 不把 0.8.1 的动画能力说成已经包含它。
TRANSITION_VERIFY_CAPABILITIES = frozenset(
    {
        "verify_transition",
    }
)

# Phase 8 / P8-3 写侧 (0.8.16)：时间轴关键帧增改与 Transition 复制。它们经编辑器时间轴
# 与文档模型写入（CreateKeyFrame / SetKeyFrameProperty / DuplicateTransition），
# 和 0.8.1 的条目级写操作不是同一批 API，最低版本单独提示。
TRANSITION_KEYFRAME_CAPABILITIES = frozenset(
    {
        "add_keyframes",
        "set_keyframe",
        "duplicate_transition",
    }
)

# Phase 4 (0.8.8)：List/Group 布局、Relation、gearDisplay、Controller。
LAYOUT_CAPABILITIES = frozenset(
    {
        "set_list_layout",
        "set_group_layout",
        "set_relation",
        "set_gear_display",
        "set_controller",
        "list_controllers",
    }
)

# Phase 8 / P8-2 (0.8.10)：资源引用图（只读）。写侧的 replace_references 尚未落地，
# 出现全工程替换语义前，这两个只读查询就是唯一能回答"谁引用了它"的入口。
REFERENCE_CAPABILITIES = frozenset(
    {
        "query_references",
        "query_dependencies",
    }
)

# Phase 8 / P8-2 写侧 (0.8.11)：全工程引用替换。单独登记而不是并进上面的只读集合——
# 它立即落盘且不进 Agent 撤销栈，缺失提示必须给对版本号，不能沿用 0.8.10 的说法。
REFERENCE_REPLACE_CAPABILITIES = frozenset(
    {
        "replace_references",
    }
)

# Phase 8 / P8-5 写侧 (0.8.13)：包级发布设置与图集约束。单独登记——它走对象模型、
# 不进组件撤销栈，且 externalReload 只是同进程重开包，缺失提示不能说成"没这个能力"
# 就像只读查询那样。
PUBLISH_SETTINGS_CAPABILITIES = frozenset(
    {
        "set_publish_settings",
    }
)

# Phase 8 / P8-5 (0.8.17)：带外清除错误的 alone 标记。它直接改 package.xml 并重开包，
# 不走验证梯子、不可撤销；最低版本单独提示，不能混进 0.8.13 的包级设置写入。
ATLAS_MARKER_CAPABILITIES = frozenset(
    {
        "clear_atlas_markers",
    }
)

# Phase 8 / P8-6 (0.8.18)：分支管理。创建与切换走工程原生 API，立即落盘且不可撤销；
# 写操作与读取的分支寻址另由 branch 参数驱动，最低版本单独提示。
BRANCH_CAPABILITIES = frozenset(
    {
        "list_branches",
        "create_branch",
        "switch_branch",
    }
)

# Phase 8 / P8-7 (0.8.19)：只读资源审计。编辑器自带的审计入口是 Pro 功能，
# 这里改由引用图与文件哈希实现，最低版本单独提示。
AUDIT_CAPABILITIES = frozenset(
    {
        "find_unused",
        "find_duplicate",
    }
)

# P9-4 (0.8.22)：包资源管理（删除/改名/移动/复制）。
# 真机 6.1.4 实测：四个原语都立即落盘、不进 Agent 撤销栈；原生 DeleteItem 不拦引用，
# 原生 MoveItem 要求目标目录已存在，因此最低版本单独提示。
PACKAGE_ITEM_CAPABILITIES = frozenset(
    {
        "delete_package_item",
        "rename_package_item",
        "move_package_item",
        "duplicate_package_item",
    }
)

# 已知旧版本插件存在破坏性缺陷的 Action 最低安全版本门控。
# insert_text 在 0.8.20~0.8.26 使用 CreateChild + AddChild，会破坏 Document.OnUpdate
# 并导致编辑器主循环停摆；0.8.27 起改用 Document.InsertObject("text") 修复。
ACTION_MIN_VERSIONS: dict[str, tuple[str, str]] = {
    "insert_text": (
        "0.8.27",
        "0.8.20~0.8.26 的 insert_text 使用 CreateChild + AddChild 会破坏编辑器主循环，必须先升级插件",
    ),
}


def _parse_semver(version: Any) -> tuple[int, ...] | None:
    if not isinstance(version, str):
        return None
    core = version.strip().lstrip("vV").split("-", 1)[0].split("+", 1)[0]
    if not core:
        return None
    parts = core.split(".")
    try:
        nums = tuple(int(part) for part in parts)
    except ValueError:
        return None
    return nums if len(nums) >= 2 else None


class BridgeError(RuntimeError):
    """桥接器连接、协议或命令错误。"""


class BridgeCommandError(BridgeError):
    """FairyGUI Editor 返回的业务错误。"""

    def __init__(self, action: str, message: str, code: str | None = None, details: dict[str, Any] | None = None) -> None:
        super().__init__(f"{action} 失败：{message}")
        self.action = action
        self.bridge_message = message
        self.code = code
        self.details = details


def status_age(status: dict[str, Any] | None) -> float:
    if status is None:
        return float("inf")
    try:
        timestamp = str(status["timestamp"])
        heartbeat = datetime.fromisoformat(timestamp.replace("Z", "+00:00")).timestamp()
        return max(0.0, time.time() - heartbeat)
    except (KeyError, TypeError, ValueError):
        return float("inf")


class BridgeClient:
    """供 CLI 和 MCP 共用的桥接客户端。"""

    def __init__(
        self,
        locator: ProjectLocator,
        launcher: EditorLauncher | None = None,
        *,
        timeout: float = 10.0,
        heartbeat_max_age: float = 15.0,
        timeout_grace: float = 2.0,
    ) -> None:
        self.locator = locator
        self.launcher = launcher if launcher is not None else EditorLauncher()
        self.timeout = timeout
        # 插件心跳按真实时间写入；阈值放宽以容忍编辑器低帧率和短暂主线程停顿。
        self.heartbeat_max_age = heartbeat_max_age
        # 超时后的宽限期：请求可能已被认领并刚好在超时后完成。
        self.timeout_grace = timeout_grace

    def project_context(self) -> ProjectContext:
        return self.locator.resolve()

    def read_status(self) -> dict[str, Any] | None:
        status_file = self.project_context().queue_root / "status.json"
        if not status_file.exists():
            return None
        try:
            value = json.loads(status_file.read_text(encoding="utf-8"))
            return value if isinstance(value, dict) else None
        except (OSError, json.JSONDecodeError):
            return None

    def describe_status(self) -> dict[str, Any]:
        context = self.project_context()
        status = self.read_status()
        plugin_version = status.get("bridgeVersion") if status else None
        version_match = (plugin_version == __version__) if plugin_version else None
        result: dict[str, Any] = {
            "project": context.as_dict(),
            "statusFile": str(context.queue_root / "status.json"),
            "heartbeatAgeSeconds": status_age(status),
            "online": status is not None and status_age(status) <= self.heartbeat_max_age,
            "bridgeClientVersion": __version__,
            "pluginVersion": plugin_version,
            "versionMatch": version_match,
            "status": status,
        }
        if status and plugin_version and not version_match:
            result["updateWarning"] = (
                f"编辑器插件版本 (v{plugin_version}) 与 Bridge 客户端版本 (v{__version__}) 不一致，"
                "建议执行更新同步并在 FairyGUI Editor 中重新打开工程。"
            )
        return result

    def _validate_status(self, status: dict[str, Any]) -> None:
        protocol = str(status.get("protocolVersion", ""))
        expected_major = PROTOCOL_VERSION.split(".", 1)[0]
        actual_major = protocol.split(".", 1)[0] if protocol else ""
        if actual_major != expected_major:
            bridge_version = status.get("bridgeVersion", "unknown")
            raise BridgeError(
                "FairyGUI Agent Bridge 协议不兼容："
                f"客户端需要 {PROTOCOL_VERSION}，编辑器报告 {protocol or '未提供'} "
                f"(bridge {bridge_version})。请更新或重新加载编辑器插件。"
            )

        capabilities = {str(item) for item in status.get("capabilities", [])}
        missing = sorted(REQUIRED_CAPABILITIES - capabilities)
        if missing:
            raise BridgeError(f"FairyGUI Agent Bridge 缺少能力：{', '.join(missing)}")

    def ensure_ready(self) -> dict[str, Any]:
        context = self.project_context()
        status = self.read_status()
        if status_age(status) <= self.heartbeat_max_age:
            self._validate_status(status)
            return status

        self.launcher.wake(context.project_file, status=status)
        activate_deadline = time.monotonic() + 2.0
        while time.monotonic() < activate_deadline:
            status = self.read_status()
            if status_age(status) <= self.heartbeat_max_age:
                self._validate_status(status)
                return status
            time.sleep(0.1)

        self.launcher.wake(context.project_file, open_project=True, status=status)
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            status = self.read_status()
            if status_age(status) <= self.heartbeat_max_age:
                self._validate_status(status)
                return status
            time.sleep(0.1)

        age = status_age(status)
        if status is None:
            raise BridgeError(
                f"未发现 {context.queue_root / 'status.json'}。请打开 {context.project_file}，"
                "并确认 FGUI Agent Bridge 插件已加载。"
            )
        raise BridgeError(
            f"FairyGUI Agent Bridge 心跳仍未恢复（{age:.1f} 秒）。请将工程窗口切到前台并检查编辑器控制台。"
        )

    def call_raw(
        self,
        action: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> dict[str, Any]:
        context = self.project_context()
        status = self.ensure_ready()
        optional = {
            LIST_ITEMS_CAPABILITIES: ("List 条目读写", "0.8.26"),
            PRIMITIVE_CREATION_CAPABILITIES: ("List/Loader 创建", "0.8.25"),
            DOCUMENT_PRIMITIVE_CAPABILITIES: ("组件原语", "0.8.24"),
            ANIMATION_CAPABILITIES: ("动画", "0.8.1"),
            TRANSITION_VERIFY_CAPABILITIES: ("Transition 校验", "0.8.15"),
            TRANSITION_KEYFRAME_CAPABILITIES: ("Transition 关键帧写入", "0.8.16"),
            LAYOUT_CAPABILITIES: ("布局/控制器", "0.8.8"),
            REFERENCE_CAPABILITIES: ("资源引用图", "0.8.10"),
            REFERENCE_REPLACE_CAPABILITIES: ("全工程引用替换", "0.8.11"),
            PUBLISH_SETTINGS_CAPABILITIES: ("包级发布设置写入", "0.8.13"),
            ATLAS_MARKER_CAPABILITIES: ("图集标记纠正", "0.8.17"),
            BRANCH_CAPABILITIES: ("分支管理", "0.8.18"),
            AUDIT_CAPABILITIES: ("资源审计", "0.8.19"),
            PACKAGE_ITEM_CAPABILITIES: ("包资源管理", "0.8.22"),
        }
        for capability_set, (label, minimum) in optional.items():
            if action in capability_set:
                capabilities = {str(item) for item in status.get("capabilities", [])}
                if action not in capabilities:
                    bridge_version = status.get("bridgeVersion", "unknown")
                    raise BridgeError(
                        f"FairyGUI Agent Bridge 缺少{label}能力：{action} "
                        f"(编辑器 bridge {bridge_version})。请更新并重新加载 {minimum} 或更高版本插件。"
                    )

        if action in ACTION_MIN_VERSIONS:
            min_version, reason = ACTION_MIN_VERSIONS[action]
            capabilities = {str(item) for item in status.get("capabilities", [])}
            bridge_version = status.get("bridgeVersion")
            actual_tuple = _parse_semver(bridge_version)
            required_tuple = _parse_semver(min_version)
            assert required_tuple is not None
            if action not in capabilities or actual_tuple is None or actual_tuple < required_tuple:
                version_label = str(bridge_version) if bridge_version else "unknown"
                raise BridgeError(
                    f"已拒绝向旧版编辑器插件发送 {action} (编辑器 bridge {version_label}，"
                    f"最低要求 {min_version})：{reason}。"
                    "请运行 `fgui-agent update --apply`（或 `scripts/sync_to_project.py --apply`）"
                    "同步插件并在 FairyGUI Editor 中重新打开工程。"
                )

        request_dir = context.queue_root / "requests"
        response_dir = context.queue_root / "responses"
        request_dir.mkdir(parents=True, exist_ok=True)
        response_dir.mkdir(parents=True, exist_ok=True)

        request_id = f"{int(time.time() * 1000)}-{uuid.uuid4().hex[:8]}"
        request_path = request_dir / f"{request_id}.json"
        response_path = response_dir / f"{request_id}.json"
        temp_path = request_path.with_suffix(".json.tmp")
        payload = {
            "id": request_id,
            "action": action,
            "params": params or {},
            "protocolVersion": PROTOCOL_VERSION,
            "createdAt": datetime.now().astimezone().isoformat(),
            "clientPid": os.getpid(),
        }
        temp_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(temp_path, request_path)

        def read_response() -> dict[str, Any] | None:
            if not response_path.exists():
                return None
            try:
                response = json.loads(response_path.read_text(encoding="utf-8"))
            finally:
                response_path.unlink(missing_ok=True)
            if not isinstance(response, dict):
                raise BridgeError(f"FairyGUI 返回了无效响应：{action}")
            return response

        call_timeout = self.timeout if timeout is None else timeout
        deadline = time.monotonic() + call_timeout
        wake_again_at = time.monotonic() + min(1.0, call_timeout / 2)
        woke_again = False
        while time.monotonic() < deadline:
            response = read_response()
            if response is not None:
                return response
            if not woke_again and time.monotonic() >= wake_again_at:
                self.launcher.wake(context.project_file, status=status)
                woke_again = True
            time.sleep(0.05)

        grace_deadline = time.monotonic() + self.timeout_grace
        while time.monotonic() < grace_deadline:
            response = read_response()
            if response is not None:
                return response
            time.sleep(0.05)

        request_path.unlink(missing_ok=True)
        raise TimeoutError(
            f"等待 FairyGUI 响应超时：{action} ({call_timeout:.1f}s)。"
            "请求可能已被编辑器认领并继续执行，重试前请先检查状态，避免写操作重复执行。"
        )

    def call(
        self,
        action: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> Any:
        response = self.call_raw(action, params, timeout=timeout)
        if not response.get("ok"):
            error = response.get("error")
            message = error.get("message") if isinstance(error, dict) else str(error or "未知错误")
            raise BridgeCommandError(action, str(message), error.get("code") if isinstance(error, dict) else None, error.get("details") if isinstance(error, dict) else None)
        return response.get("result")
