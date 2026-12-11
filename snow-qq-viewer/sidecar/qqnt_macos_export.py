#!/usr/bin/env python3
"""macOS QQ NT 数据库密钥提取 sidecar（Apple Silicon / arm64）。

职责：
1. 静态解析 ``wrapper.node`` 的 Mach-O 结构，在 ``__text`` 段里定位引用诊断字符串
   ``nt_sqlite3_key_v2: db=%p zDb=%s`` 的函数，算出函数入口的虚拟地址（VA）。
2. 用 lldb 以调试方式启动 QQ，等 wrapper.node 加载后按「加载地址 + VA」设断点，
   登录时命中 nt_sqlite3_key_v2 的函数，从 x2/x3 寄存器读出 16 字节密钥。
3. 密钥只通过输出 JSON 单次传出，不落盘。

只读本地数据，不联网。原理与算法参考 dxfxbfg/qq-cli（MIT）的 find_key_func.py /
getkey_helper.py，按插件的安全约定（密钥仅经 stdout 单次传出）改写。

用法（由插件后台调用，不建议手工运行）：
    python3 qqnt_macos_export.py --outdir <插件数据目录> --account <QQ号> \
        --kill-qq-first --no-copy-db --no-decrypt --no-extract --keep-qq-after-key
"""

from __future__ import annotations

import argparse
import json
import os
import struct
import subprocess
import sys
import time
from pathlib import Path

# 诊断字符串：QQ 打开数据库时打印 nt_sqlite3_key_v2: db=%p zDb=%s，
# 我们反查引用它的函数，在函数入口下断点抓参数。
TARGET_LOG_STRING = b"nt_sqlite3_key_v2: db=%p zDb=%s"
DEFAULT_DB_BASENAME = "nt_msg.db"
DEFAULT_QQ_APP = "/Applications/QQ.app"
DEFAULT_WRAPPER = "/Applications/QQ.app/Contents/Resources/app/wrapper.node"

# arm64 序言：PACIBSP (0xD503233F) 或 STP X29, X30, [SP, #imm]! (0xA9Bxxxxx)。
# 用高 22 位区分 STP pre-index 与普通 STP/其他指令，避免掩码写错。
ARM_PACIBSP = 0xD503233F
ARM_STP_PREINDEX_STEM = 0xA9B00000 >> 22  # 0b1010011011


def _is_arm_prologue(ins: int) -> bool:
    if ins == ARM_PACIBSP:
        return True
    return (ins >> 22) == ARM_STP_PREINDEX_STEM
# x86_64 序言：endbr64 或 push rbp
X86_PROLOGUE_PREFIXES = (0xFC0F, 0x55)


class ScriptError(RuntimeError):
    """可预期的用户侧错误。"""


def log(message: str) -> None:
    print(f"[qq-macos] {message}", file=sys.stderr, flush=True)


# ---------------------------------------------------------------------------
# Mach-O 静态分析
# ---------------------------------------------------------------------------

def _read_slice(data: bytes) -> tuple[bytes, str]:
    """返回 (目标架构切片, 架构名)。fat 二进制取本轮支持的切片；单架构直接取整份。"""
    if len(data) < 8:
        raise ScriptError("wrapper.node 不是可识别的 Mach-O 二进制")
    # magic 按文件字节判断：fat 是大端，瘦 Mach-O 是小端。
    if data[:4] == b"\xca\xfe\xba\xbe":  # fat
        narch = struct.unpack(">I", data[4:8])[0]
        if narch > 32:
            raise ScriptError("wrapper.node 的 fat 头异常")
        for i in range(narch):
            base = 8 + i * 20
            if base + 16 > len(data):
                break
            cputype = struct.unpack(">i", data[base : base + 4])[0]
            offset = struct.unpack(">I", data[base + 8 : base + 12])[0]
            size = struct.unpack(">I", data[base + 12 : base + 16])[0]
            if cputype == 0x0100000C:  # CPU_TYPE_ARM64
                return data[offset : offset + size], "arm64"
            if cputype == 0x01000007:  # CPU_TYPE_X86_64
                return data[offset : offset + size], "x86_64"
        raise ScriptError("wrapper.node 的 fat 二进制里没有 arm64/x86_64 切片")
    if data[:4] in (b"\xcf\xfa\xed\xfe", b"\xce\xfa\xed\xfe"):  # Mach-O 64/32（小端）
        cputype = struct.unpack("<I", data[4:8])[0]
        arch = "x86_64" if cputype == 0x01000007 else "arm64"
        return data, arch
    raise ScriptError("wrapper.node 不是可识别的 Mach-O 二进制")


def _parse_macho(slice_data: bytes) -> dict:
    """解析单架构 Mach-O，返回段/节信息。"""
    # Mach-O 64/32 的 magic 以小端字节序存放：FEEDFACF -> cf fa ed fe（64 位），
    # FEEDFACE -> ce fa ed fe（32 位）。用 magic 本身判断位数。
    if slice_data[:4] not in (b"\xcf\xfa\xed\xfe", b"\xce\xfa\xed\xfe"):
        raise ScriptError("wrapper.node 不是可识别的 Mach-O 二进制")
    is_64 = slice_data[:4] == b"\xcf\xfa\xed\xfe"
    if not is_64:
        raise ScriptError("只支持 64 位 Mach-O 的 wrapper.node")
    ncmds = struct.unpack("<I", slice_data[16:20])[0]
    text_vmaddr = 0
    text_size = 0
    text_fileoff = 0
    # __cstring 节用于定位字符串 VA
    cstring_vmaddr = 0
    cstring_size = 0
    cstring_fileoff = 0
    # mach_header_64 固定 32 字节：magic@0 cputype@4 cpusubtype@8 filetype@12
    # ncmds@16 sizeofcmds@20 flags@24 reserved@28，load command 从 32 开始。
    offset = 32
    for _ in range(ncmds):
        if offset + 8 > len(slice_data):
            break
        cmd = struct.unpack("<I", slice_data[offset : offset + 4])[0]
        cmdsize = struct.unpack("<I", slice_data[offset + 4 : offset + 8])[0]
        # cmdsize 为 0 会让 offset 原地踏步，越界则后续 unpack 会抛错。
        if cmdsize < 8 or offset + cmdsize > len(slice_data):
            break
        if cmd == 0x19:  # LC_SEGMENT_64
            # segment_command_64 布局：cmd@0 cmdsize@4 segname@8 vmaddr@24
            # vmsize@32 fileoff@40 filesize@48 maxprot@56 initprot@60 nsects@64
            vmaddr = struct.unpack("<Q", slice_data[offset + 24 : offset + 32])[0]
            segname = slice_data[offset + 8 : offset + 24].split(b"\x00")[0].decode("ascii", "replace")
            if segname == "__TEXT":
                text_vmaddr = vmaddr
                nsects = struct.unpack("<I", slice_data[offset + 64 : offset + 68])[0]
                sec_off = offset + 72
                for _ in range(nsects):
                    if sec_off + 80 > len(slice_data):
                        break
                    secname = slice_data[sec_off : sec_off + 16].split(b"\x00")[0].decode("ascii", "replace")
                    if secname == "__text":
                        text_vmaddr = struct.unpack("<Q", slice_data[sec_off + 32 : sec_off + 40])[0]
                        text_size = struct.unpack("<Q", slice_data[sec_off + 40 : sec_off + 48])[0]
                        # section_64.offset 是 uint32，位于节内 +48。
                        text_fileoff = struct.unpack("<I", slice_data[sec_off + 48 : sec_off + 52])[0]
                    elif secname == "__cstring":
                        cstring_vmaddr = struct.unpack("<Q", slice_data[sec_off + 32 : sec_off + 40])[0]
                        cstring_size = struct.unpack("<Q", slice_data[sec_off + 40 : sec_off + 48])[0]
                        cstring_fileoff = struct.unpack("<I", slice_data[sec_off + 48 : sec_off + 52])[0]
                    sec_off += 80
        offset += cmdsize
    return {
        "text_vmaddr": text_vmaddr,
        "text_size": text_size,
        "text_fileoff": text_fileoff,
        "cstring_vmaddr": cstring_vmaddr,
        "cstring_size": cstring_size,
        "cstring_fileoff": cstring_fileoff,
    }


def find_string_vas(slice_data: bytes, meta: dict) -> list[int]:
    """在 __cstring 段定位诊断字符串，返回其虚拟地址列表。"""
    if not meta["cstring_size"]:
        raise ScriptError("wrapper.node 里没有 __cstring 段")
    start = meta["cstring_vmaddr"]
    size = meta["cstring_size"]
    # 直接使用 section_64.offset；旧文件缺少该字段时才用 __text 的 vmaddr 差反推。
    fileoff = meta.get("cstring_fileoff") or (
        meta["text_fileoff"] + (meta["cstring_vmaddr"] - meta["text_vmaddr"])
    )
    end = fileoff + size
    out: list[int] = []
    pos = fileoff
    while pos < end:
        hit = slice_data.find(TARGET_LOG_STRING, pos, end)
        if hit < 0:
            break
        out.append(meta["cstring_vmaddr"] + (hit - fileoff))
        pos = hit + 1
    return out


def _arm_find_add(text: bytes, imm12: int) -> list[int]:
    """在 text 里找 ADD (immediate) 指令中 imm12 匹配的位置（字节偏移）。

    ADD (immediate, 64-bit) 编码：sf=1 op=0 S=0 100010 sh imm12 Rn Rd，
    高 7 位 opcode 在 bits 24-30，stem 为 0b1001000（0x91 取 >>24）。
    """
    hits = []
    for i in range(0, len(text) - 4, 4):
        ins = struct.unpack("<I", text[i : i + 4])[0]
        if (ins >> 24) == 0x91:  # ADD (immediate)
            imm = (ins >> 10) & 0xFFF
            if imm == imm12:
                hits.append(i)
    return hits


def _arm_find_adrp(text: bytes, text_base_va: int, page: int) -> list[int]:
    """在 text 里找 ADRP 指令，其目标页等于 page。

    text_base_va 是 __text 段的虚拟地址；指令的 PC 页必须按虚拟地址计算，
    不能直接用文件偏移（文件偏移与 vmaddr 不一定相等）。
    """
    hits = []
    for i in range(0, len(text) - 4, 4):
        ins = struct.unpack("<I", text[i : i + 4])[0]
        # ADRP: bit31=1, bits28:24=10000；bits30:29 是 immlo，不能用 >>24 == 0x90 锁死。
        if (ins & 0x9F000000) == 0x90000000:
            immlo = (ins >> 29) & 0x3
            immhi = (ins >> 5) & 0x7FFFF
            raw = (immhi << 2) | immlo
            # sign_extend(21 位) 后按 4KB 页缩放；负数偏移用 64 位环绕运算。
            imm = raw - (1 << 21) if raw & (1 << 20) else raw
            pc_page = (text_base_va + i) & ~0xFFF
            page_addr = (pc_page + imm * 0x1000) & ((1 << 64) - 1)
            if (page_addr & ~0xFFF) == (page & ~0xFFF):
                hits.append(i)
    return hits


def find_arm64_function_va(slice_data: bytes, meta: dict, string_vas: list[int]) -> list[int]:
    """arm64：定位引用诊断字符串的函数入口 VA。"""
    text = slice_data[meta["text_fileoff"] : meta["text_fileoff"] + meta["text_size"]]
    if not text:
        raise ScriptError("wrapper.node 里没有 __text 段")
    text_base_va = meta["text_vmaddr"]

    candidates: list[int] = []
    for str_va in string_vas:
        adrp_page = str_va & ~0xFFF
        add_imm = str_va & 0xFFF
        adrp_hits = _arm_find_adrp(text, text_base_va, adrp_page)
        add_hits = _arm_find_add(text, add_imm)
        if not adrp_hits or not add_hits:
            continue
        # 同一对 ADRP/ADD 组成完整引用：ADRP 之后紧跟的若干指令里找到对应 ADD
        for a_off in adrp_hits:
            for b_off in add_hits:
                if not (a_off < b_off <= a_off + 0x200):
                    continue
                # 在 ADRP 位置向上找最近的序言（包含序言本身，避免 range 上界差一）
                start = min(a_off, b_off)
                for back in range(0, min(start, 0x1000) + 4, 4):
                    pos = start - back
                    ins = struct.unpack("<I", text[pos : pos + 4])[0]
                    if _is_arm_prologue(ins):
                        va = text_base_va + pos
                        if va not in candidates:
                            candidates.append(va)
                        break
    return candidates


def find_x86_function_va(slice_data: bytes, meta: dict, string_vas: list[int]) -> list[int]:
    """x86_64（best-effort）：定位引用诊断字符串的函数入口 VA。"""
    text = slice_data[meta["text_fileoff"] : meta["text_fileoff"] + meta["text_size"]]
    text_base_va = meta["text_vmaddr"]
    candidates: list[int] = []
    for str_va in string_vas:
        for i in range(1, len(text) - 6):
            if text[i] != 0x8D:  # LEA
                continue
            rex = text[i - 1]
            if rex & 0xF8 != 0x48:
                continue
            modrm = text[i + 1]
            if modrm & 0xC7 != 0x05:  # [rip+disp32]
                continue
            disp = struct.unpack("<i", text[i + 2 : i + 6])[0]
            instr_va = text_base_va + i - 1
            if instr_va + 7 + disp == str_va:
                # 向上找最近的 x86 序言
                start = i - 1
                for back in range(0, min(start, 0x1000)):
                    pos = start - back
                    if text[pos] in (0x55, 0xCC) or text[pos:pos + 2] == b"\x0f\x1f":
                        va = text_base_va + pos
                        if va not in candidates:
                            candidates.append(va)
                        break
    return candidates


def find_key_function_va(wrapper_path: Path, arch_hint: str | None = None) -> tuple[list[int], str]:
    """静态定位 wrapper.node 中引用诊断字符串的函数 VA，返回 (候选 VA 列表, 架构)。"""
    if not wrapper_path.is_file():
        raise ScriptError(f"wrapper.node 不存在: {wrapper_path}")
    data = wrapper_path.read_bytes()
    slice_data, arch = _read_slice(data)
    # 运行时要求 arm64：只发 arm64 的 lldb 寄存器约定，x86 版本只做静态展示。
    if arch == "x86_64" and arch_hint == "arm64":
        raise ScriptError(
            "当前 wrapper.node 只有 x86_64 切片；该路径仅在 Apple Silicon（arm64）上支持。"
        )
    meta = _parse_macho(slice_data)
    string_vas = find_string_vas(slice_data, meta)
    if not string_vas:
        raise ScriptError("未找到目标字符串: nt_sqlite3_key_v2: db=%p zDb=%s")
    if arch == "arm64":
        candidates = find_arm64_function_va(slice_data, meta, string_vas)
    else:
        candidates = find_x86_function_va(slice_data, meta, string_vas)
    if not candidates:
        raise ScriptError(f"未在 {arch} 的 __text 段里找到引用目标字符串的函数")
    return candidates, arch


# ---------------------------------------------------------------------------
# lldb 自动化抓密钥
# ---------------------------------------------------------------------------

LLDB_SCRIPT = r'''
import lldb
import json
import os
import struct
import sys
import time

OUT = os.environ["QQMAC_JSON_OUT"]
LOG = os.environ.get("QQMAC_LOG", "")
# 两段等待预算由外层按 --timeout 派生，保证脚本内部先于 lldb/后台超时结束。
MODULE_WAIT = float(os.environ.get("QQMAC_MODULE_WAIT", "120"))
BP_WAIT = float(os.environ.get("QQMAC_BP_WAIT", "330"))

def log(msg):
    line = "[qq-lldb %s] %s" % (time.strftime("%H:%M:%S"), msg)
    if LOG:
        try:
            with open(LOG, "a") as f:
                f.write(line + "\n")
        except OSError:
            pass
    print(line, flush=True)

def result(payload):
    payload = dict(payload)
    payload["ok"] = bool(payload.get("ok"))
    data = json.dumps(payload)
    # 结果文件含明文密钥，仅本次进程可读，避免被同机其他用户读取。
    fd = os.open(OUT, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        try:
            # 文件已存在时 O_CREAT 不会收紧旧权限，显式再设一次。
            os.fchmod(fd, 0o600)
        except (AttributeError, OSError):
            pass
        os.write(fd, data.encode("utf-8"))
    finally:
        os.close(fd)
    print("QQMAC_RESULT=" + data, flush=True)

target = lldb.target
if not target or not target.IsValid():
    result({"ok": False, "error": "lldb 没有可用的 target"})
    sys.exit(0)

proc = target.GetProcess()
if not proc or not proc.IsValid():
    result({"ok": False, "error": "lldb 没有可用的进程"})
    sys.exit(0)

log("process 已就绪, pid=%d" % proc.GetProcessID())

# lldb 以 --stop-at-entry 启动，进程停在入口；先恢复运行，wrapper.node 才会被 dlopen。
proc.Continue()

# 等 wrapper.node 加载（QQ 可能先加载其他模块，稍等）
wrapper_base = None
deadline = time.time() + MODULE_WAIT
while time.time() < deadline:
    time.sleep(0.2)
    state = proc.GetState()
    if state in (lldb.eStateExited, lldb.eStateCrashed, lldb.eStateDetached):
        result({"ok": False, "error": "QQ 在加载 wrapper.node 前已退出（是否被安全软件拦截？）"})
        sys.exit(0)
    for mod in target.GetModules():
        if mod.GetFileSpec().GetFilename() != "wrapper.node":
            continue
        base = mod.GetObjectFileHeaderAddress().GetLoadAddress(target)
        if base:
            wrapper_base = base
            path = mod.GetFileSpec().fullpath
            log("wrapper.node 已加载 base=0x%x path=%s" % (base, path))
            break
    if wrapper_base:
        break

if not wrapper_base:
    proc.Detach()
    result({"ok": False, "error": "等待 wrapper.node 加载超时（QQ 是否完整启动？）"})
    sys.exit(0)

# 进程仍在运行，先暂停才能可靠地插入断点。
proc.Stop()
for _ in range(50):
    if proc.GetState() == lldb.eStateStopped:
        break
    time.sleep(0.1)
if proc.GetState() != lldb.eStateStopped:
    result({"ok": False, "error": "无法暂停 QQ 进程以设置断点"})
    sys.exit(0)

# 静态分析得到函数 VA 列表（由外层传入，这里直接用环境变量里的 JSON）
vas = [int(v, 16) for v in os.environ["QQMAC_VAS"].split() if v]
if not vas:
    proc.Detach()
    result({"ok": False, "error": "没有可用的函数 VA"})
    sys.exit(0)

bp_addrs = [wrapper_base + v for v in vas]
breakpoints = []
for addr in bp_addrs:
    b = target.BreakpointCreateByAddress(addr)
    if b.IsValid() and b.GetNumLocations() > 0:
        breakpoints.append(b)
        log("断点已设置 @0x%x (loc=%d)" % (addr, b.GetNumLocations()))
    else:
        log("断点地址不可用 @0x%x，已跳过" % addr)
if not breakpoints:
    proc.Detach()
    result({"ok": False, "error": "无法在 wrapper.node 上创建断点"})
    sys.exit(0)

# 恢复运行，等断点命中
proc.Continue()
log("已恢复运行，等待密钥断点命中…")

deadline = time.time() + BP_WAIT
while time.time() < deadline:
    time.sleep(0.5)
    state = proc.GetState()
    if state in (lldb.eStateExited, lldb.eStateCrashed, lldb.eStateDetached):
        result({"ok": False, "error": "QQ 在等待密钥期间退出，请重试"})
        sys.exit(0)
    if state != lldb.eStateStopped:
        continue
    thread = proc.GetSelectedThread()
    if not thread.IsValid():
        proc.Continue()
        continue
    # 多个候选地址都下了断点，只处理真正停在候选入口的那次。
    frame = thread.GetFrameAtIndex(0)
    pc = frame.GetPC() if frame and frame.IsValid() else 0
    if pc not in bp_addrs:
        proc.Continue()
        continue
    x1 = thread.GetRegisterValue("x1")
    x2 = thread.GetRegisterValue("x2")
    x3 = thread.GetRegisterValue("x3")
    if not (x1.IsValid() and x2.IsValid() and x3.IsValid()):
        proc.Continue()
        continue
    addr = x2.GetValueAsUnsigned()
    length = x3.GetValueAsUnsigned()
    # 读取前先约束长度，避免异常参数触发大块内存读取。
    if not addr or not (8 <= length <= 128):
        proc.Continue()
        continue
    err = lldb.SBError()
    raw = proc.ReadMemory(addr, length, err)
    if err.Fail() or not raw:
        proc.Continue()
        continue
    key = raw.decode("ascii", "replace")
    zdb = ""
    zdb_addr = x1.GetValueAsUnsigned()
    if zdb_addr:
        cstr_err = lldb.SBError()
        s = proc.ReadCStringFromMemory(zdb_addr, 128, cstr_err)
        if cstr_err.Success() and s:
            zdb = s
    # 登录库 login.db 用的是全账号通用的固定 key，不是聊天记录的密钥，跳过。
    if "login" in zdb.lower():
        log("命中 login.db 的固定 key，跳过，继续等待聊天记录密钥…")
        proc.Continue()
        continue
    # key 长度随 QQ 版本/库而异，这里只要求是可打印 ASCII；是否可用交给后续
    # SQLCipher 实际解密验证（sync.py 会返回解密失败）。
    if not (8 <= len(key) <= 128) or not all(32 <= ord(c) < 127 for c in key):
        log("命中但密钥形态不合法（长度 %d），继续等待…" % len(key))
        proc.Continue()
        continue
    # 密钥只经结果 JSON 单次传出，日志与 stderr 不得出现明文。
    log("命中 nt_sqlite3_key_v2 zDb=%s key_len=%d" % (zdb, len(key)))
    proc.Detach()
    result({"ok": True, "key": key, "zDb": zdb})
    sys.exit(0)

proc.Detach()
result({"ok": False, "error": "等待密钥超时（请在 QQ 里完成登录后重试）"})
'''


def detect_qq_app(qq_app_arg: str | None) -> str:
    candidates = []
    if qq_app_arg:
        candidates.append(qq_app_arg)
    candidates.append(DEFAULT_QQ_APP)
    home = Path.home()
    candidates.append(str(home / "Applications" / "QQ.app"))
    for candidate in candidates:
        exe = Path(candidate) / "Contents" / "MacOS" / "QQ"
        if exe.is_file():
            return str(exe)
    raise ScriptError("未找到 QQ.app：请确认 QQ 已安装，或用 --qq-app 指定路径")


def detect_wrapper(wrapper_arg: str | None, qq_exe: str) -> Path:
    candidates = []
    if wrapper_arg:
        candidates.append(Path(wrapper_arg))
    candidates.append(Path(DEFAULT_WRAPPER))
    qq_app = Path(qq_exe).parent.parent.parent
    candidates.append(qq_app / "Contents" / "Resources" / "app" / "wrapper.node")
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    raise ScriptError("未找到 wrapper.node：QQ 可能尚未完整安装，或用 --wrapper 指定路径")


def find_lldb() -> str:
    for candidate in ("lldb", "/usr/bin/lldb", "/usr/local/bin/lldb"):
        path = subprocess.run(["which", candidate], capture_output=True, text=True)
        if path.returncode == 0 and path.stdout.strip():
            return path.stdout.strip().splitlines()[0]
    raise ScriptError("未找到 lldb：请安装 Xcode Command Line Tools（xcode-select --install）")


def check_sip_debug(lldb_bin: str) -> None:
    """SIP 的调试限制会拒绝 lldb 附加进程，提前检查并给出可执行的恢复指引。"""
    try:
        proc = subprocess.run(["csrutil", "status"], capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.TimeoutExpired):
        return  # 检测不到就交给 lldb 自己报错
    output = (proc.stdout or "") + (proc.stderr or "")
    if "debug restrictions" in output and ("enabled with debug" in output):
        raise ScriptError(
            "macOS 的 SIP 调试限制已开启，lldb 无法附加 QQ。请在恢复模式执行 "
            "「csrutil enable --without debug」后重启，再重新提取密钥。"
        )


def run_lldb(lldb_bin: str, qq_exe: str, vas: list[int], json_out: Path, timeout: float) -> dict:
    """用 lldb 以调试方式启动 QQ 抓密钥，返回结果 JSON。"""
    env = dict(os.environ)
    env["QQMAC_JSON_OUT"] = str(json_out)
    # 密钥不再写入日志文件；显式清掉父进程可能继承的同名变量。
    env.pop("QQMAC_LOG", None)
    env["QQMAC_VAS"] = " ".join(f"0x{va:x}" for va in vas)
    env["QQMAC_HOOK"] = str(json_out.parent / "lldb_hook.py")
    # 把总预算拆成两段：模块加载 + 断点等待。两段之和必须早于 lldb/后台超时，
    # 这样脚本自己先写出超时结果，finally 与 detach 才有机会执行。
    module_wait = min(120.0, max(30.0, timeout * 0.5))
    bp_wait = max(60.0, min(330.0, timeout - module_wait - 20.0))
    env["QQMAC_MODULE_WAIT"] = f"{module_wait:.0f}"
    env["QQMAC_BP_WAIT"] = f"{bp_wait:.0f}"
    # 用环境变量传脚本路径，避免 lldb 的 -o 命令把带空格的路径拆开。
    script_expr = 'exec(open(__import__("os").environ["QQMAC_HOOK"]).read())'
    # -o 是同步执行的：先 --stop-at-entry 把控制权交回脚本，脚本再恢复运行、
    # 轮询 wrapper.node、暂停后下断点，否则 process launch 会一直阻塞到进程退出。
    cmd = [
        lldb_bin, "-b", qq_exe,
        "-o", "process launch --stop-at-entry",
        "-o", f"script {script_expr}",
    ]
    log(f"执行 lldb: {' '.join(cmd)}")
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": f"lldb 等待密钥超时（{timeout:.0f}s）"}
    except OSError as exc:
        raise ScriptError(f"无法运行 lldb: {exc}") from exc

    # 优先读 JSON 结果文件；没有则解析 stdout
    if json_out.is_file():
        try:
            return json.loads(json_out.read_text("utf-8"))
        except (OSError, ValueError):
            pass
    for line in reversed(proc.stdout.splitlines()):
        if line.startswith("QQMAC_RESULT="):
            try:
                return json.loads(line[len("QQMAC_RESULT="):])
            except ValueError:
                pass
    tail = (proc.stderr or proc.stdout or "").strip()
    hint = ""
    if "attach" in tail.lower() or "csrutil" in tail.lower() or "SIP" in tail:
        hint = "若提示调试被拒绝，请在恢复模式执行 csrutil enable --without debug 后重试。"
    return {"ok": False, "error": f"lldb 未返回结果: {tail[-400:]}" + (" " + hint if hint else "")}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="macOS QQ NT 数据库密钥提取（Apple Silicon）。")
    parser.add_argument("--qq-app", help="QQ.app 路径，默认 /Applications/QQ.app")
    parser.add_argument("--wrapper", help="wrapper.node 路径，默认自动检测")
    parser.add_argument("--kill-qq-first", action="store_true", help="启动前先结束正在运行的 QQ")
    parser.add_argument("--outdir", required=True, help="输出目录（插件数据目录）")
    parser.add_argument("--account", default="", help="QQ 号（仅用于日志）")
    parser.add_argument("--timeout", type=float, default=660.0, help="等待密钥的秒数，默认 660")
    parser.add_argument("--static-only", action="store_true", help="只输出静态定位的 VA，不启动 QQ")
    # 兼容 background.mjs 的统一调用参数：macOS 路径下这些步骤不适用，仅接收不使用。
    parser.add_argument("--no-copy-db", action="store_true", help="兼容参数：macOS 只抓密钥，不复制数据库")
    parser.add_argument("--no-decrypt", action="store_true", help="兼容参数：macOS 只抓密钥，不解密")
    parser.add_argument("--no-extract", action="store_true", help="兼容参数：macOS 只抓密钥，不做消息提取")
    parser.add_argument("--keep-qq-after-key", action="store_true", help="兼容参数：macOS 抓到密钥后不结束 QQ（lldb 会 detach）")
    args = parser.parse_args(argv)

    outdir = Path(args.outdir).expanduser()
    outdir.mkdir(parents=True, exist_ok=True)
    json_out = outdir / "macos_key.json"

    try:
        qq_exe = detect_qq_app(args.qq_app)
        wrapper = detect_wrapper(args.wrapper, qq_exe)
        log(f"QQ: {qq_exe}")
        log(f"wrapper: {wrapper}")
        vas, arch = find_key_function_va(wrapper, arch_hint="arm64")
        log(f"静态定位 {arch} 函数 VA: {[hex(v) for v in vas]}")
        if args.static_only:
            print(json.dumps({"ok": True, "vas": [hex(v) for v in vas], "arch": arch}))
            return 0

        if args.kill_qq_first:
            subprocess.run(["pkill", "-x", "QQ"], capture_output=True)
            log("已尝试结束正在运行的 QQ")
            time.sleep(2)

        # 把 lldb 内嵌脚本写到临时文件供 execfile 使用
        lldb_script_path = outdir / "lldb_hook.py"
        lldb_script_path.write_text(LLDB_SCRIPT, "utf-8")

        lldb_bin = find_lldb()
        check_sip_debug(lldb_bin)
        result = run_lldb(lldb_bin, qq_exe, vas, json_out, args.timeout)
        if result.get("ok") and isinstance(result.get("key"), str):
            log(f"密钥提取成功（长度 {len(result['key'])}）")
            print(json.dumps(result))
            return 0
        error = result.get("error") or "没有捕获到密钥"
        log(f"密钥提取失败: {error}")
        print(json.dumps({"ok": False, "error": error}))
        return 1
    except ScriptError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1
    except Exception as exc:  # noqa: BLE001 - 交给插件后台统一展示
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}))
        return 1
    finally:
        # 密钥与中间产物不落盘：删掉 lldb 脚本、结果文件与历史日志残留。
        for name in ("lldb_hook.py", "macos_key.json", "lldb-key.log"):
            (outdir / name).unlink(missing_ok=True)


if __name__ == "__main__":
    raise SystemExit(main())
