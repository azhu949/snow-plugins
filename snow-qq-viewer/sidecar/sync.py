#!/usr/bin/env python3
"""QQ NT 本地数据库只读同步 sidecar。

职责：
1. 定位包含 nt_msg.db 的目录（或用 --db-dir 指定）。
2. 复制数据库与 WAL/SHM/material 副本到输出目录，绝不写回原目录。
3. 去掉腾讯自定义的 1024 字节头，用 SQLCipher CLI 导出明文库。
4. 查询会话与消息表，递归解析 40800 Protobuf，输出 qq_view.json。

密钥只从环境变量 QQ_VIEW_KEY 读取，避免出现在进程命令行里。
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any, Callable, Iterable

DB_BASENAME = "nt_msg.db"
HEADER_SIZE = 1024
OUTPUT_NAME = "qq_view.json"
SYNC_STATE_NAME = "sync-state.json"

# [临时诊断]: 记录无法识别的消息，便于确认正文实际存放在哪一列/哪种编码。
# [性能]: 采样要递归解析 protobuf 并写大 JSON，会增加同步期间的 CPU 与内存占用，
# 默认关闭；需要排查时用 QQ_VIEW_DEBUG=1 打开。
DEBUG_ENABLED = os.environ.get("QQ_VIEW_DEBUG") == "1"
DEBUG_UNPARSED: list[dict[str, Any]] = []

# QQ NT 文本消息常见的 type 值；2 / 9 已在真实样本中验证可提取正文。
TEXTISH_TYPES = {1, 2, 9, 129}

# [安全修复]: 媒体消息类型。类型判定优先于正文判定，
# 否则图片载荷里被解析出来的短碎片（如 cq-P）会被当成聊天正文。
MEDIA_TYPE_KIND = {3: "image", 6: "file", 7: "voice", 8: "video"}

NOISE_STRINGS = {
    "g",
    "ҕ",
    "Ҕјi",
    "ÅҔјi",
    "ǅҔјi",
    "Т",
    "У",
    "Ş{",
    "ң\tȣ",
}

# [UX修复]: QQ 图片/视频元素常把本地路径或不透明 fileId 当字符串塞进 40800，
# 旧逻辑会把它们当正文显示。下面这些模式用于在提取阶段直接判为媒体载荷。
MEDIA_PATH_RE = re.compile(
    r"\.(?:png|jpe?g|gif|webp|bmp|heic|avif|tiff?|mp4|mov|mkv|amr|silk|m4a|mp3|wav|pdf|docx?|xlsx?|pptx?|zip|rar|7z)"
    r"(?:\?[^\s]*)?\*?[\"']?$",
    re.I,
)

# [安全修复]: QQ 图片/视频载荷里会带 CDN 域名。它只是下载线索，
# 插件绝不请求该域名，也绝不把它当正文展示。
MEDIA_CDN_RE = re.compile(
    r"multimedia\.nt\.qq\.com|gchatpic_new|/download\?|/download/",
    re.I,
)

# QQ NT 的图片文件名就是载荷里的 md5（32 位十六进制）。
MD5_HEX_RE = re.compile(r"(?<![0-9A-Fa-f])([0-9A-Fa-f]{32})(?![0-9A-Fa-f])")


class SyncError(RuntimeError):
    """可预期的同步失败，错误信息会原样交给插件后台。"""


def read_varint(buf: bytes, offset: int) -> tuple[int | None, int]:
    value = 0
    shift = 0
    pos = offset
    while pos < len(buf) and shift < 70:
        byte = buf[pos]
        pos += 1
        value |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return value, pos
        shift += 7
    return None, offset


def looks_printable(text: str) -> bool:
    if not text:
        return False
    printable = sum(1 for ch in text if ch in "\n\t " or ch.isprintable())
    return printable / max(len(text), 1) > 0.92


def is_noise(text: str) -> bool:
    text = text.strip("\x00\r\n\t ")
    if not text or text in NOISE_STRINGS:
        return True
    # [UX修复]: 单个 emoji 是用户可见的正文（QQ 的 emoji 消息就只有一个字符），
    # 不能被「单字符非汉字非字母数字即噪声」的规则丢掉。
    if (
        len(text) == 1
        and not ("\u4e00" <= text <= "\u9fff")
        and not text.isalnum()
        and ord(text) < 0x1F000
    ):
        return True
    if re.fullmatch(r"nt_[0-9]+", text):
        return True
    if "我们已成功添加为好友" in text and "可以开始聊天" in text:
        return True
    if re.fullmatch(r"[$]?[0-9A-Fa-f]{16,}\.(jpg|jpeg|png|gif|webp|mp4|amr|silk)", text, re.I):
        return True
    if "NTOSFull::" in text or "/storage/emulated/" in text:
        return True
    if MEDIA_CDN_RE.search(text):
        return True
    if re.fullmatch(r"[A-Za-z0-9_+\-/=]{40,}", text):
        return True
    if text.startswith("{") and len(text) > 400:
        return True
    return False


def text_score(text: str) -> int:
    score = 0
    if any("\u4e00" <= ch <= "\u9fff" for ch in text):
        score += 8
    if any(ch.isalpha() or ch.isdigit() for ch in text):
        score += 3
    if any(ord(ch) > 0xFFFF for ch in text):
        score += 2
    if text.startswith(("http://", "https://")):
        # [安全修复]: 链接（尤其是 QQ 媒体 CDN 地址）不是聊天正文，降权而不是加权。
        score -= 8
    if len(text) >= 4:
        score += 2
    if re.search(r"[\u0400-\u04ff]", text):
        score -= 5
    if re.fullmatch(r"[A-Za-z0-9_+\-/=]{20,}", text):
        score -= 6
    return score


def decode_utf8_chunk(chunk: bytes) -> str | None:
    try:
        text = chunk.decode("utf-8")
    except UnicodeDecodeError:
        return None
    text = "".join(ch for ch in text if ch in "\n\t " or ch.isprintable())
    text = text.strip("\x00\r\n\t ")
    if not looks_printable(text) or is_noise(text):
        return None
    return text


def protobuf_strings(buf: bytes, depth: int = 0) -> list[str]:
    # [UX修复]: 引用回复消息的正文嵌在多层 protobuf 里，旧深度 5 取不到。
    if not buf or depth > 12:
        return []
    out: list[str] = []
    pos = 0
    while pos < len(buf):
        tag, next_pos = read_varint(buf, pos)
        if tag is None or tag == 0:
            pos += 1
            continue
        wire_type = tag & 0x7
        pos = next_pos
        if wire_type == 0:
            _, pos = read_varint(buf, pos)
        elif wire_type == 1:
            pos += 8
        elif wire_type == 5:
            pos += 4
        elif wire_type == 2:
            length, pos2 = read_varint(buf, pos)
            if length is None:
                pos += 1
                continue
            end = pos2 + length
            if length < 0 or end > len(buf):
                pos += 1
                continue
            chunk = buf[pos2:end]
            text = decode_utf8_chunk(chunk)
            if text is not None:
                out.append(text)
            if length >= 3:
                out.extend(protobuf_strings(chunk, depth + 1))
            pos = end
        else:
            pos += 1
    return out


def byte_run_strings(buf: bytes) -> list[str]:
    out: list[str] = []
    current = bytearray()

    def flush() -> None:
        nonlocal current
        if not current:
            return
        chunk = bytes(current)
        current = bytearray()
        text = chunk.decode("utf-8", "ignore")
        text = "".join(ch for ch in text if ch in "\n\t " or ch.isprintable())
        text = text.strip("\x00\r\n\t ")
        if text and looks_printable(text) and not is_noise(text):
            out.append(text)

    for byte in buf:
        if byte in (9, 10, 13) or 32 <= byte <= 126 or byte >= 0x80:
            current.append(byte)
        else:
            flush()
    flush()
    return out


def unique(items: Iterable[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        if item not in seen:
            seen.add(item)
            out.append(item)
    return out


def extract_candidates(blob: bytes | None) -> list[str]:
    if not blob:
        return []
    return unique(protobuf_strings(blob) + byte_run_strings(blob))


def looks_like_media_path(text: str) -> bool:
    """[UX修复]: 载荷里剥离出来的本地绝对路径/相对缓存路径不是聊天正文。

    实测图片消息的正文常被解成「rD:\\soft\\tencent\\QQ\\...\\<md5>.png」这种
    带 1 位噪声前缀的路径；旧逻辑只做 is_noise 整串匹配，长度达标就当正文显示。
    """
    value = str(text or "").strip().strip("\"'")
    if not value:
        return False
    if re.match(r"^.{0,8}?[A-Za-z]:[\\/]", value):
        return True
    if re.match(r"^.{0,8}?nt_data[\\/]", value, re.I):
        return True
    if re.search(r"[A-Za-z]:[\\/][^\\r\\n]*?\.(?:png|jpe?g|gif|webp|bmp|heic|avif|mp4|mov|amr|silk|m4a|mp3|wav)$", value, re.I):
        return True
    return False


def is_placeholder_or_token(text: str) -> bool:
    """[UX修复]: 「{{...}}」这类未展开的模板占位不是正文。"""
    value = str(text or "").strip()
    if not value:
        return True
    if "{{" in value and "}}" in value and not re.search(r"[\u4e00-\u9fff]", value):
        return True
    return False


def media_hint_kind(text: str) -> str:
    """识别被解析器当成文本吐出来的媒体载荷（本地路径 / 不透明 fileId）。"""
    value = text.strip().strip("\"'")
    if not value:
        return ""
    # [UX修复]: QQ 表情缓存 nt_data/Emoji/emoji-recv，本地文件可直接展示。
    if re.search(r"nt_data[\\/]+emoji|emoji-recv", value, re.I):
        return "image"
    if MEDIA_CDN_RE.search(value) or re.search(r"nt_data[\\/]+pic|[\\/]pic[\\/]", value, re.I):
        return "image"
    if re.search(r"nt_data[\\/]+video|[\\/]video[\\/]", value, re.I):
        return "video"
    if re.search(r"nt_data[\\/]+ptt|[\\/]ptt[\\/]", value, re.I):
        return "voice"
    if re.search(r"nt_data[\\/]+file|[\\/]filerecv[\\/]", value, re.I):
        return "file"
    if (
        MEDIA_PATH_RE.search(value)
        and (re.search(r"[A-Za-z]:[\\/]", value) or len(value) >= 40)
        and not re.search(r"[\u4e00-\u9fff]", value)
    ):
        return "image"
    if re.fullmatch(r"[A-Za-z0-9_+\-/=&]{40,}", value):
        return "image"
    return ""


def media_hint_from_blob(blob: bytes | None) -> str:
    if not blob:
        return ""
    lower = blob.lower()
    if (
        b"gchatpic_new" in lower
        or b"nt_data\\pic" in lower
        or b"nt_data/pic" in lower
        or b"\\pic\\" in lower
        or b"/pic/" in lower
        or b"nt_data\\emoji" in lower
        or b"nt_data/emoji" in lower
        or b"emoji-recv" in lower
        or b"\\emoji\\" in lower
        or b"/emoji/" in lower
    ):
        return "image"
    if b"nt_data\\video" in lower or b"nt_data/video" in lower or b"\\video\\" in lower or b"/video/" in lower:
        return "video"
    if b"nt_data\\ptt" in lower or b"nt_data/ptt" in lower or b"\\ptt\\" in lower or b"/ptt/" in lower:
        return "voice"
    if b"nt_data\\file" in lower or b"nt_data/file" in lower or b"\\filerecv\\" in lower or b"/filerecv/" in lower:
        return "file"
    return ""


def json_scalar_strings(value: Any) -> list[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        out: list[str] = []
        for child in value.values():
            out.extend(json_scalar_strings(child))
        return out
    if isinstance(value, list):
        out: list[str] = []
        for child in value:
            out.extend(json_scalar_strings(child))
        return out
    return []


def embedded_texts(value: str) -> list[str]:
    """[UX修复]: 从 JSON / XML 载荷里取出真正可读的文本节点。

    QQ NT 的引用回复、卡片消息会把正文放在 JSON 的 content/text 字段
    或 XML 的 <content> 文本节点里，旧逻辑只把整段 JSON/XML 当候选，
    过长时会被 is_noise 丢掉，导致正文变成「暂不支持的消息类型」。
    """
    text = value.strip()
    out: list[str] = []
    start = text.find("{")
    end = text.rfind("}")
    if 0 <= start < end:
        try:
            data = json.loads(text[start : end + 1])
        except Exception:
            data = None
        if data is not None:
            out.extend(json_scalar_strings(data))
    if "<" in text and ">" in text:
        for match in re.finditer(r">([^<>]{2,500})<", text):
            out.append(match.group(1))
    cleaned: list[str] = []
    for item in out:
        item = "".join(ch for ch in item if ch in "\n\t " or ch.isprintable()).strip()
        if item and len(item) <= 1000:
            cleaned.append(item)
    return cleaned


# [UX修复]: QQ 用「[动画表情]」「[图片]」这类方括号占位表示媒体，后面偶尔跟着
# 一个残留符号（例如 ¯）。它们不是用户能读的正文，必须剥掉占位再判断。
# 只认媒体/系统占位白名单；[记笔记]、[开门呀] 这类是表情或卡片标题，属于可见内容。
PLACEHOLDER_PREFIX_RE = re.compile(
    r"^\s*\[(?:图片|动画表情|表情|语音|视频|文件|位置|链接|红包|转账|名片|音乐|分享|聊天记录|"
    r"系统消息|其他消息|未知消息|暂不支持的消息类型)\]\s*"
)

# [UX修复]: 纯 emoji 消息的正文就是 emoji 字节（40800 里的 f45101），
# 旧逻辑按「无中文短碎片」丢掉，面板上只剩"暂不支持"。
EMOJI_RE = re.compile(r"[\U0001F000-\U0001FAFF\u2190-\u21FF\u2600-\u27BF\u2B00-\u2BFF\uFE0F\u200D]{1,8}")

# [UX修复]: QQ 经典表情消息没有 45101 文本，只有 40800.47601 = face id。
# 旧逻辑会把载荷字节当正文，显示成「ȼۜk」这类乱码；这里按 QQ 自带的方括号名称还原。
# 只收录编号稳定的经典表情（0-104），超出范围统一显示 [表情]，避免张冠李戴。
QQ_FACE_NAMES = {
    0: "微笑",
    1: "撇嘴",
    2: "色",
    3: "发呆",
    4: "得意",
    5: "流泪",
    6: "害羞",
    7: "闭嘴",
    8: "睡",
    9: "大哭",
    10: "尴尬",
    11: "发怒",
    12: "调皮",
    13: "呲牙",
    14: "惊讶",
    15: "难过",
    16: "酷",
    17: "冷汗",
    18: "抓狂",
    19: "吐",
    20: "偷笑",
    21: "可爱",
    22: "白眼",
    23: "傲慢",
    24: "饥饿",
    25: "困",
    26: "惊恐",
    27: "流汗",
    28: "憨笑",
    29: "大兵",
    30: "奋斗",
    31: "咒骂",
    32: "疑问",
    33: "嘘",
    34: "晕",
    35: "折磨",
    36: "衰",
    37: "骷髅",
    38: "敲打",
    39: "再见",
    40: "擦汗",
    41: "抠鼻",
    42: "鼓掌",
    43: "糗大了",
    44: "坏笑",
    45: "左哼哼",
    46: "右哼哼",
    47: "哈欠",
    48: "鄙视",
    49: "委屈",
    50: "快哭了",
    51: "阴险",
    52: "亲亲",
    53: "吓",
    54: "可怜",
    55: "菜刀",
    56: "西瓜",
    57: "啤酒",
    58: "篮球",
    59: "乒乓球",
    60: "咖啡",
    61: "饭",
    62: "猪头",
    63: "玫瑰",
    64: "凋谢",
    65: "示爱",
    66: "爱心",
    67: "心碎",
    68: "蛋糕",
    69: "闪电",
    70: "炸弹",
    71: "刀",
    72: "足球",
    73: "瓢虫",
    74: "便便",
    75: "月亮",
    76: "太阳",
    77: "礼物",
    78: "拥抱",
    79: "强",
    80: "弱",
    81: "握手",
    82: "胜利",
    83: "抱拳",
    84: "勾引",
    85: "拳头",
    86: "差劲",
    87: "爱你",
    88: "NO",
    89: "OK",
    90: "爱情",
    91: "飞吻",
    92: "跳跳",
    93: "发抖",
    94: "怄火",
    95: "转圈",
    96: "磕头",
    97: "回头",
    98: "跳绳",
    99: "挥手",
    100: "激动",
    101: "街舞",
    102: "献吻",
    103: "左太极",
    104: "右太极",
}
FACE_ID_FIELD = 47601

# [UX修复]: 载荷里的二进制被 latin-1 解出来会落在拉丁扩展/西里尔/阿拉伯等区，
# 这些字符不是聊天内容，只有在「确认是表情消息」时才用它替换。
NOISE_TEXT_RE = re.compile(r"[\u0080-\u08ff\u1d00-\u1d7f\u2c80-\u2cff]")


def looks_like_noise_text(text: str) -> bool:
    """载荷字节解出来的乱码：可读字符（西文/汉字）占不到一半，且含扩展区字符。"""
    if not text:
        return False
    readable = len(re.findall(r"[0-9A-Za-z\u4e00-\u9fff]", text))
    if readable * 2 > len(text):
        return False
    return bool(NOISE_TEXT_RE.search(text))

# [UX修复]: QQ 的 @ 提及元素会把一小段原始字节残留在正文前面，
# 例如「8 再见 我这里…」其实是「@Kong 再见…」。这里剥掉开头的 1 位噪声字符；
# 只有紧跟 @ 或中文时才处理，避免误伤「86 折」这类正常数字开头。
LEADING_NOISE_RE = re.compile(
    r"^(?:[0-9A-Za-z*_\-]{2,6}(?=@)|[0-9A-Za-z*_\-]\s*(?=[@\u4e00-\u9fff]))"
)


def clean_leading_noise(text: str) -> str:
    value = LEADING_NOISE_RE.sub("", str(text or ""), count=1).strip()
    if value in ("", "@"):
        return ""
    return value


# [UX修复]: QQ 的 @ 提及在 40800 里是一个独立的 uid 元素，正文只有 1 位残留噪声，
# 昵称要靠 uid 反查名片。这里只取非发送者的 uid，避免把发送者当成被 @ 的人。
AT_UID_RE = re.compile(r"u_[0-9A-Za-z_-]{10,}")


def append_at_mention(
    text: str,
    blob: bytes | None,
    sender_uid: str,
    profile_names: dict[str, str],
    table_kind: str,
    raw: str | None = None,
) -> str:
    """[UX修复]: 群聊纯文本的 @ 提及还原为「@昵称 正文」。"""
    if table_kind != "group" or not text or text.startswith("@"):
        return text
    if not blob:
        return text
    # [性能]: latin-1 原文复用调用方已解码的结果。
    if raw is None:
        raw = blob.decode("latin-1", "ignore")
    for uid in AT_UID_RE.findall(raw):
        if uid == str(sender_uid or ""):
            continue
        name = profile_names.get(uid)
        if name:
            return f"@{name} {text}"
    return text


# [UX修复]: 引用体里的 @ 有时保存成 QQ 号文本（如「@2014880665 来首应景的歌」），
# 面板上直接显示号码没有意义，这里用名片表把号码换回昵称。
AT_UIN_RE = re.compile(r"@(\d{5,12})(?!\d)")


def resolve_at_uins(text: str, profile_names: dict[str, str] | None) -> str:
    if not text or "@" not in text:
        return text
    names = profile_names or {}

    def repl(match: re.Match[str]) -> str:
        hit = names.get(match.group(1))
        return f"@{hit}" if hit else match.group(0)

    return AT_UIN_RE.sub(repl, text)


# [UX修复]: 装饰性符号（修饰字母、变音符、零宽字符）不构成正文；
# 之前的 [动画表情]¯ 就是占位符 + 这类符号，被当成了独立文本。
DECORATION_RE = re.compile(r"[\u00a0-\u00bf\u02b0-\u02ff\u0300-\u036f\u2000-\u200f\ufeff]+")


# [UX修复]: JSON / XML 容器本身不是聊天正文，只取它内部的文本节点。
STRUCTURED_PAYLOAD_RE = re.compile(
    r'^\s*\{|<\?xml|<msg\b|</msg>|<reply\b|"(?:content|text|elements|msgId|reply)"\s*:',
    re.I,
)


def is_structured_payload(text: str) -> bool:
    return bool(STRUCTURED_PAYLOAD_RE.search(text))


def choose_text(
    blob: bytes | None,
    msg_type: int,
    exclude: set[str] | None = None,
    candidates: list[str] | None = None,
) -> str:
    # [性能]: 同一份载荷在正文识别、图片定位、@ 还原里各解析一次太浪费，
    # 调用方算好的候选串直接传进来复用。
    if candidates is None:
        candidates = extract_candidates(blob)
    if not candidates:
        return ""
    excluded = {str(item or "").strip() for item in (exclude or set()) if str(item or "").strip()}
    expanded: list[str] = []
    for candidate in candidates:
        embedded = embedded_texts(candidate)
        if embedded:
            # [UX修复]: JSON / XML 载荷本身不是正文，只保留内部文本节点。
            expanded.extend(embedded)
        else:
            expanded.append(candidate)
    candidates = unique(expanded)
    ranked = sorted(candidates, key=lambda s: (text_score(s), len(s)), reverse=True)
    threshold = 3 if msg_type in TEXTISH_TYPES else 8
    media_type = msg_type in MEDIA_TYPE_KIND
    for candidate in ranked:
        if candidate.strip() in excluded:
            continue
        if media_hint_kind(candidate):
            continue
        # [UX修复]: 媒体本地路径、未展开的模板占位不是正文，直接跳过。
        if looks_like_media_path(candidate) or is_placeholder_or_token(candidate):
            continue
        # [UX修复]: 先剥掉「[动画表情]」「[图片]」占位与残留装饰符号，再判断是否还有正文。
        # 旧逻辑只过滤完全等于 [xxx] 的候选，[动画表情]¯ 会漏过去并显示成占位文字。
        value = PLACEHOLDER_PREFIX_RE.sub("", candidate.strip())
        value = DECORATION_RE.sub("", value).strip()
        if not value:
            continue
        # 剥离后必须有真正可读字符，纯符号（¯、ˇ、?）不是正文。
        if not re.search(r"[0-9A-Za-z\u4e00-\u9fff]", value):
            continue
        # [UX修复]: JSON / XML 容器本身不显示，正文由 embedded_texts 提取。
        if is_structured_payload(value):
            continue
        # [安全修复]: 图片/文件/语音/视频消息里的非中文短碎片不是正文，
        # 不能把 cq-P、?Na5'GtUg$ 这类载荷片段显示成消息内容。
        if media_type and not re.search(r"[\u4e00-\u9fff]", value):
            continue
        if text_score(value) >= threshold:
            # [UX修复]: 去掉 @ 提及元素残留的 1 位噪声前缀（「8 再见…」应为「再见…」）。
            return clean_leading_noise(value)
    # [UX修复]: 纯 emoji 消息兜底。只在没有可用文字时才走这里，避免抢走正常正文。
    for candidate in ranked:
        value = DECORATION_RE.sub("", candidate.strip()).strip()
        if len(value) <= 16 and EMOJI_RE.fullmatch(value):
            return value
    return ""


def classify(msg_type: int, text: str, blob: bytes | None = None) -> str:
    blob_kind = media_hint_from_blob(blob)
    if blob_kind:
        return blob_kind
    # [安全修复]: 媒体类型优先于正文判定。旧逻辑「有文本就算 text」会把
    # 图片载荷里解析出的 cq-P / ?Na5'GtUg$ 之类碎片当正文。
    type_kind = MEDIA_TYPE_KIND.get(msg_type)
    if type_kind:
        return type_kind
    if text:
        return "text"
    return "other"


MEDIA_INDEX_VERSION = 2


def scan_media_dirs(roots: list[Path]) -> dict[str, int]:
    """只列目录、记录修改时间；不解析文件名，避免每次同步都扫 3 万个文件。"""
    state: dict[str, int] = {}
    stack = [str(root) for root in roots if root.is_dir()]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as entries:
                for entry in entries:
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(entry.path)
                    except OSError:
                        continue
        except OSError:
            continue
        try:
            state[current] = os.stat(current).st_mtime_ns
        except OSError:
            state[current] = 0
    return state


def scan_media_files(dir_path: str) -> list[str]:
    try:
        with os.scandir(dir_path) as entries:
            return [entry.name for entry in entries if entry.is_file(follow_symlinks=False)]
    except OSError:
        return []


def media_index_from_dirs(dirs: dict[str, dict[str, Any]]) -> dict[str, str]:
    rank = {".png": 0, ".gif": 0, ".webp": 0, ".jpg": 1, ".jpeg": 1, ".bmp": 2, ".avif": 2}
    best: dict[str, tuple[int, str]] = {}
    for dir_path, state in dirs.items():
        for name in state.get("f") or []:
            stem, dot, ext = name.rpartition(".")
            if not dot:
                stem, ext = name, ""
            match = re.fullmatch(r"([0-9A-Fa-f]{32})(?:_(\d+))?", stem)
            if not match:
                continue
            md5 = match.group(1).lower()
            size = match.group(2)
            # 原图优先，其次 720 缩略图，最后其他尺寸；同尺寸再按格式排序。
            priority = 0 if size is None else (1 if size == "720" else 2)
            priority = priority * 10 + rank.get(f".{ext.lower()}" if ext else "", 9)
            current = best.get(md5)
            if current is None or priority < current[0]:
                best[md5] = (priority, os.path.join(dir_path, name))
    return {key: value[1] for key, value in best.items()}


def build_media_index(db_dir: Path, cache_dir: Path | None = None) -> dict[str, str]:
    """[安全修复]: 只读索引本机已缓存的图片，md5 -> 绝对路径。

    QQ NT 把原图存在 nt_data/Pic/<月份>/Ori/<md5>.<ext>，
    缩略图为 nt_data/Pic/<月份>/Thumb/<md5>_0.jpg / <md5>_720.jpg。
    这里只读取文件名，不读取图片内容，也不访问任何网络地址。

    [性能]: 缓存按目录保存文件名与目录 mtime。群里常来新图，但每次只有
    一两个目录的 mtime 变化，只重扫这些目录，不必全量重建 3 万文件的索引。
    """
    # [UX修复]: 表情（nt_data/Emoji/emoji-recv）与图片共用 md5 文件名，
    # 旧索引只扫 nt_data/Pic，导致表情只能靠载荷里的相对路径命中，缺路径时不显示。
    roots = [db_dir.parent / "nt_data" / "Pic", db_dir.parent / "nt_data" / "Emoji"]
    cache_path = Path(cache_dir) / "media-index.json" if cache_dir else None
    cached_dirs: dict[str, dict[str, Any]] = {}
    if cache_path:
        try:
            cached = json.loads(cache_path.read_text("utf-8"))
        except (OSError, ValueError):
            cached = None
        if isinstance(cached, dict) and cached.get("version") == MEDIA_INDEX_VERSION:
            raw = cached.get("dirs")
            if isinstance(raw, dict):
                cached_dirs = {
                    str(key): value for key, value in raw.items() if isinstance(value, dict)
                }
    current = scan_media_dirs(roots)
    dirs: dict[str, dict[str, Any]] = {}
    changed = not cached_dirs
    for dir_path, mtime in current.items():
        old = cached_dirs.get(dir_path)
        if old is not None and old.get("m") == mtime and isinstance(old.get("f"), list):
            dirs[dir_path] = {"m": mtime, "f": old["f"]}
            continue
        dirs[dir_path] = {"m": mtime, "f": scan_media_files(dir_path)}
        changed = True
    if set(dirs) != set(cached_dirs):
        changed = True
    index = media_index_from_dirs(dirs)
    if cache_path and changed and index:
        try:
            cache_path.parent.mkdir(parents=True, exist_ok=True)
            cache_path.write_text(
                json.dumps({"version": MEDIA_INDEX_VERSION, "dirs": dirs}, ensure_ascii=False),
                "utf-8",
            )
        except OSError:
            pass
    return index


def media_path_from(
    blob: bytes | None,
    media_index: dict[str, str] | None = None,
    media_root: Path | None = None,
    candidates: list[str] | None = None,
    raw: str | None = None,
) -> str:
    """从消息载荷还原图片的本地绝对路径；只接受真实存在的文件，绝不拼 CDN 地址。"""
    if not blob:
        return ""
    # [性能]: 候选串与 latin-1 原文由调用方复用，避免同一载荷反复解析。
    if candidates is None:
        candidates = extract_candidates(blob)
    for candidate in candidates:
        match = re.search(
            r"([A-Za-z]:[\\/][^\r\n]*?\.(?:png|jpe?g|gif|webp|bmp|heic|avif))(?:\?[^\s]*)?\*?[\"']?",
            candidate,
            re.I,
        )
        if not match:
            continue
        value = match.group(1).strip().rstrip("*\"'")
        try:
            path = Path(value)
            if path.is_file():
                return str(path)
        except OSError:
            continue
    # [UX修复]: 载荷里有时只有相对 nt_data 路径（表情、缩略图），拼到 QQ 数据根目录下。
    if media_root:
        for candidate in candidates:
            match = re.search(
                r"(nt_data[\\/][^\r\n]*?\.(?:png|jpe?g|gif|webp|bmp|heic|avif))(?:\?[^\s]*)?\*?[\"']?",
                candidate,
                re.I,
            )
            if not match:
                continue
            value = match.group(1).strip().rstrip("*\"'")
            try:
                path = Path(media_root) / value
                if path.is_file():
                    return str(path)
            except OSError:
                continue
    # [安全修复]: 载荷里只有 md5 时，用本机索引映射到已缓存的原图/缩略图。
    # 注意：md5 会被 is_noise 判为不透明 token，所以这里直接扫描原始字节，不依赖候选文本。
    if media_index:
        if raw is None:
            raw = blob.decode("latin-1", "ignore")
        for md5 in MD5_HEX_RE.findall(raw):
            hit = media_index.get(md5.lower())
            if hit:
                return hit
    return ""


# [UX修复]: 引用卡片行里混着 uid、昵称、被引用正文摘要和图片 md5。
# 这里只保留可读摘要，避免把 "@u_xxx 原消息" 这类内部标识当成引用内容。
QUOTE_SPEC_RE = re.compile(r"^&?spec=|^&spec", re.I)
QUOTE_MIN_LEN = 1
QUOTE_PUNCT = "，。！？；：、“”‘’（）【】《》…—·~,.!?;:'\"()[]<>"


def quote_text_ok(value: str) -> bool:
    """[UX修复]: 引用摘要必须是可读文本。

    QQ 会把部分引用载荷压缩成二进制碎片，解出来像「ʂk」这种拉丁扩展字符；
    这类内容比不显示更迷惑，直接判为噪声，只保留 ASCII、汉字和常见标点。
    """
    for ch in value:
        if ch.isascii():
            continue
        if "\u4e00" <= ch <= "\u9fff":
            continue
        if ch in QUOTE_PUNCT:
            continue
        return False
    return True


def extract_quote(
    blob: bytes | None,
    sender_uid: str,
    profile_names: dict[str, str] | None,
    media_index: dict[str, str] | None = None,
    media_root: Path | None = None,
    exclude_text: str = "",
) -> dict[str, str] | None:
    """从引用卡片行 / 正文行的 40800 载荷里还原「被引用者 + 引用摘要/图片」。"""
    if not blob:
        return None
    names = profile_names or {}
    raw = blob.decode("latin-1", "ignore")
    uids = unique(AT_UID_RE.findall(raw))
    name = ""
    for uid in uids:
        if str(uid) == str(sender_uid or ""):
            continue
        hit = names.get(uid)
        if hit:
            name = hit
            break
    if not name:
        for uid in uids:
            hit = names.get(uid)
            if hit:
                name = hit
                break

    texts: list[str] = []
    at_texts: list[str] = []
    excluded = str(exclude_text or "").strip()
    for candidate in extract_candidates(blob):
        value = PLACEHOLDER_PREFIX_RE.sub("", candidate.strip())
        value = DECORATION_RE.sub("", value).strip()
        if not value:
            continue
        # 正文自身不是引用摘要。
        if excluded and value == excluded:
            continue
        # 单字符原件多是载荷噪声（p / j / z）；数字或汉字才可能是有意义的引用摘要。
        if len(value) == 1 and not value.isdigit() and not re.search(r"[\u4e00-\u9fff]", value):
            continue
        if value == name:
            continue
        if AT_UID_RE.fullmatch(value) or MD5_HEX_RE.fullmatch(value):
            continue
        if QUOTE_SPEC_RE.search(value) or media_hint_kind(value):
            continue
        if looks_like_media_path(value) or is_placeholder_or_token(value):
            continue
        if re.fullmatch(r"[A-Za-z0-9_+\-/=&.~]{12,}", value):
            continue
        if not re.search(r"[0-9A-Za-z\u4e00-\u9fff]", value):
            continue
        if not quote_text_ok(value):
            continue
        # [UX修复]: @ 片段只是定位信息，真正被引用的正文（如链接）在别的元素里。
        if value.startswith("@"):
            at_texts.append(value)
            continue
        texts.append(value)

    # [UX修复]: 只有 @ 没有其它内容时才退回 @ 片段，避免把普通提及当引用。
    chosen = texts or at_texts
    text = max(chosen, key=lambda item: (len(item), item))[:300] if chosen else ""
    text = resolve_at_uins(text, names)
    media_path = media_path_from(blob, media_index, media_root)
    if not name and not text and not media_path:
        return None
    return {"name": name, "text": text, "mediaPath": media_path}


def iter_protobuf_fields(buf: bytes) -> Iterable[tuple[int, int, Any]]:
    """遍历 protobuf 顶层字段，产出 (字段号, wire type, 片段或整数)。"""
    pos = 0
    while pos < len(buf):
        tag, next_pos = read_varint(buf, pos)
        if tag is None or tag == 0:
            pos += 1
            continue
        field = tag >> 3
        wire = tag & 0x7
        pos = next_pos
        if wire == 0:
            value, pos = read_varint(buf, pos)
            yield field, wire, value
        elif wire == 1:
            if pos + 8 > len(buf):
                return
            yield field, wire, buf[pos : pos + 8]
            pos += 8
        elif wire == 5:
            if pos + 4 > len(buf):
                return
            yield field, wire, buf[pos : pos + 4]
            pos += 4
        elif wire == 2:
            length, pos2 = read_varint(buf, pos)
            if length is None or length < 0 or pos2 + length > len(buf):
                pos += 1
                continue
            yield field, wire, buf[pos2 : pos2 + length]
            pos = pos2 + length
        else:
            pos += 1


def collect_texts(buf: bytes, fields: set[int], depth: int = 0) -> list[str]:
    if depth > 4:
        return []
    out: list[str] = []
    for field, wire, value in iter_protobuf_fields(buf):
        if wire != 2 or not isinstance(value, (bytes, bytearray)):
            continue
        if field in fields:
            text = decode_utf8_chunk(value)
            if text:
                out.append(text)
        if depth < 4:
            out.extend(collect_texts(value, fields, depth + 1))
    return out


def parse_40800(blob: bytes | None) -> tuple[list[str], bytes | None, list[str]]:
    """[UX修复]: 按字段结构拆解 40800。

    实测结构（2026-12-04）：
    - 45101: 正文文本片段（@ 提及与正文各占一个）
    - 45105 / 40020: 被 @ / 被引用者 uid
    - 47423: 引用元素的子消息，内部的 45101 才是被引用的正文（如链接）
    旧的「取最长候选」会把正文当引用，这里改为按字段归属判断。
    """
    if not blob:
        return [], None, []
    # 一条消息由多个 field 40800 元素组成（@ 元素、正文元素、引用元素各一段），
    # 必须全部展开，不能只取第一个。
    chunks = [
        bytes(value)
        for field, wire, value in iter_protobuf_fields(blob)
        if field == 40800 and wire == 2 and isinstance(value, (bytes, bytearray))
    ]
    if not chunks:
        chunks = [blob]
    body: list[str] = []
    reply: bytes | None = None
    uids: list[str] = []
    for chunk in chunks:
        for field, wire, value in iter_protobuf_fields(chunk):
            if wire != 2 or not isinstance(value, (bytes, bytearray)):
                continue
            if field == 45101:
                text = decode_utf8_chunk(value)
                if text:
                    body.append(text)
            elif field == 47423:
                reply = bytes(value)
            elif field in (40020, 45105):
                text = decode_utf8_chunk(value)
                if text:
                    uids.append(text)
    return body, reply, uids


def find_face_id(buf: bytes, depth: int = 0) -> int:
    """[UX修复]: 递归找 40800 里的 face id；只有经典表情消息才有这个字段。"""
    if depth > 3:
        return 0
    for field, wire, value in iter_protobuf_fields(buf):
        if field == FACE_ID_FIELD and wire == 0 and isinstance(value, int):
            return value
        if wire == 2 and isinstance(value, (bytes, bytearray)):
            hit = find_face_id(bytes(value), depth + 1)
            if hit:
                return hit
    return 0


def face_text_from(blob: bytes | None) -> str:
    """[UX修复]: 表情消息还原成「[玫瑰]」这种 QQ 自带名称。"""
    if not blob:
        return ""
    face_id = find_face_id(blob)
    if not face_id:
        return ""
    name = QQ_FACE_NAMES.get(face_id)
    return f"[{name}]" if name else "[表情]"


def build_quote_from_reply(
    reply: bytes | None,
    uids: list[str],
    profile_names: dict[str, str] | None,
    media_index: dict[str, str] | None,
    media_root: Path | None,
) -> dict[str, str] | None:
    """[UX修复]: 只把 47423 子消息当作引用，普通 @ 消息不会被误判。"""
    if not reply:
        return None
    names = profile_names or {}
    texts = []
    for value in collect_texts(reply, {45101}):
        cleaned = DECORATION_RE.sub("", PLACEHOLDER_PREFIX_RE.sub("", value.strip())).strip()
        if cleaned:
            texts.append(cleaned)
    # [UX修复]: 被引用消息本身可能是「@某人 正文」，引用块要按元素顺序完整拼接，
    # 不能只挑非 @ 的片段，否则引用里的 @ 会丢失。
    text = " ".join(texts).strip()[:300]
    text = resolve_at_uins(text, names)
    media_path = media_path_from(reply, media_index, media_root)
    name = ""
    for uid in list(uids) + collect_texts(reply, {40020, 45105}):
        hit = names.get(uid)
        if hit:
            name = hit
            break
    # [UX修复]: reply 只存正文时，@ 的昵称要靠 45105 的 uid 反查补回。
    # 被引用消息作者自己的 uid（40020）与 @ 的 uid 不同，避免把作者当被 @ 的人。
    owner_uids = set(collect_texts(reply, {40020}))
    for uid in collect_texts(reply, {45105}):
        if uid in owner_uids:
            continue
        hit = names.get(uid)
        if hit and hit != name and text and not text.startswith("@"):
            text = f"@{hit} {text}"
            break
    if not name and not text and not media_path:
        return None
    return {"name": name, "text": text, "mediaPath": media_path}


def backfill_quote_at(
    quote: dict[str, str] | None,
    history: list[dict[str, Any]],
    sender_uid: str,
    current_ts: int,
) -> dict[str, str] | None:
    """[UX修复]: QQ 有时把引用的被引用消息摘要成纯正文，@ 元素被丢掉。

    例如引用体只剩「太阳走了」，而原消息是「@AAA_不讲骚话萧师傅 太阳走了」。
    这里只做一件事：在同会话历史里找「同一作者、时间更早、以该正文结尾、
    且以 @ 昵称 开头」的消息，把 @ 前缀补回引用文本。
    命中条件很窄（作者必须等于引用卡片里的被引用者），宁可不补也不猜错。
    """
    if not quote:
        return quote
    body = str(quote.get("text") or "").strip()
    name = str(quote.get("name") or "").strip()
    if not body or "@" in body or not name:
        return quote
    best: dict[str, Any] | None = None
    for item in history or []:
        text = str(item.get("text") or "").strip()
        if not text.startswith("@"):
            continue
        if not text.endswith(body) or len(text) <= len(body):
            continue
        if str(item.get("senderName") or "").strip() != name:
            continue
        if str(item.get("senderUid") or "") == str(sender_uid or ""):
            continue
        ts = int(item.get("ts") or 0)
        if current_ts and ts and ts >= current_ts:
            continue
        if best is None or ts > int(best.get("ts") or 0):
            best = item
    if not best:
        return quote
    match = re.match(r"^(@[^\s@]{1,40})\s+\S", str(best.get("text") or "").strip())
    if not match:
        return quote
    updated = dict(quote)
    updated["text"] = f"{match.group(1)} {body}"[:300]
    return updated


def quote_is_reliable(
    quote: dict[str, str] | None,
    text: str,
    media_path: str,
    sender_name: str,
) -> bool:
    """[UX修复]: 正文行的载荷里也可能内嵌 reply 元素。

    只有能明确指向「另一个人 / 另一张图」时才当作引用，避免把 @ 提及
    或正文自身误判成引用块。
    """
    if not quote:
        return False
    name = str(quote.get("name") or "").strip()
    body = str(quote.get("text") or "").strip()
    media = str(quote.get("mediaPath") or "").strip()
    if media and media != str(media_path or "").strip():
        return True
    if not name or name == str(sender_name or "").strip():
        return False
    if not body:
        return True
    current = str(text or "").strip()
    # [UX修复]: 短摘要（如引用一张图时的「5」）本来就可能出现在正文里，
    # 只有足够长的片段重合才说明是正文自身。
    if current and len(body) >= 4 and (body in current or current in body):
        return False
    return len(body) >= 2


def to_seconds(value: Any) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return 0
    if number > 10**12:
        number //= 1000
    return number if number > 0 else 0


def iso_now() -> str:
    return dt.datetime.now(dt.timezone.utc).astimezone().isoformat(timespec="seconds")


def candidate_db_dirs(account: str) -> list[Path]:
    """平台自适应的 nt_msg.db 候选目录。

    Windows 沿用腾讯安装目录习惯；macOS 的 QQ NT 固定放在
    ~/Library/Application Support/QQ/nt_qq_<hash>/nt_db/nt_msg.db，
    账号目录名是哈希而非 QQ 号，因此直接枚举子目录。
    """
    home = Path.home()
    roots: list[Path] = []
    if sys.platform == "darwin":
        roots.append(home / "Library" / "Application Support" / "QQ")
    else:
        roots.extend(
            [
                home / "Documents" / "Tencent Files",
                home / "Documents" / "Tencent Files" / "nt_qq",
            ]
        )
        public = os.environ.get("PUBLIC")
        if public:
            roots.append(Path(public) / "Documents" / "Tencent Files")
        for drive in ("C:", "D:", "E:", "F:"):
            roots.append(Path(f"{drive}/Program Files/Tencent/QQNT/file/Tencent Files"))
            roots.append(Path(f"{drive}/soft/tencent/QQ/file/Tencent Files"))
            roots.append(Path(f"{drive}/Tencent/QQ/file/Tencent Files"))

    out: list[Path] = []
    for root in roots:
        try:
            if not root.is_dir():
                continue
        except OSError:
            continue
        if account:
            out.append(root / account / "nt_qq" / "nt_db")
        try:
            for child in root.iterdir():
                if not child.is_dir():
                    continue
                out.append(child / "nt_qq" / "nt_db")
                out.append(child / "nt_db")
        except OSError:
            continue
    return out


def resolve_db_dir(db_dir_arg: str | None, account: str) -> Path:
    if db_dir_arg:
        candidate = Path(db_dir_arg).expanduser()
        if (candidate / DB_BASENAME).is_file():
            return candidate
        raise SyncError(f"指定的数据目录里没有 {DB_BASENAME}: {candidate}")
    for candidate in candidate_db_dirs(account):
        try:
            if (candidate / DB_BASENAME).is_file():
                return candidate
        except OSError:
            continue
    raise SyncError("未找到 nt_msg.db：请在设置里填写 QQ 数据目录，或确认 QQ 已登录过")


def copy_db_bundle(
    db_dir: Path, work_dir: Path, strip_main: bool = False
) -> tuple[Path, list[Path], bool]:
    work_dir.mkdir(parents=True, exist_ok=True)
    copied: list[Path] = []
    main_stripped = False
    source_db = db_dir / DB_BASENAME
    if not source_db.is_file():
        raise SyncError(f"数据库不存在: {source_db}")

    names = [DB_BASENAME]
    for suffix in ("-wal", "-shm", "-first.material", "-last.material"):
        if (db_dir / f"{DB_BASENAME}{suffix}").is_file():
            names.append(f"{DB_BASENAME}{suffix}")
    try:
        for extra in db_dir.glob(f"{DB_BASENAME}*.material"):
            if extra.name not in names:
                names.append(extra.name)
    except OSError:
        pass

    for name in names:
        source = db_dir / name
        if not source.is_file():
            continue
        target = work_dir / name
        if name == DB_BASENAME and strip_main:
            # [性能]: 主库有 1 GB 级，先整份复制再剥头等于写两遍；
            # 这里复制时直接跳过 QQ 的 1024 字节头，只写一遍。
            try:
                with source.open("rb") as src, target.open("wb") as dst:
                    src.seek(HEADER_SIZE)
                    shutil.copyfileobj(src, dst, length=4 * 1024 * 1024)
                copied.append(target)
                main_stripped = True
                continue
            except OSError as exc:
                try:
                    target.unlink()
                except OSError:
                    pass
                raise SyncError(f"复制数据库失败（QQ 可能正占用文件）: {exc}") from exc
        try:
            shutil.copy2(source, target)
            copied.append(target)
        except OSError as exc:
            if name == DB_BASENAME:
                raise SyncError(f"复制数据库失败（QQ 可能正占用文件）: {exc}") from exc
    target_db = work_dir / DB_BASENAME
    if not target_db.is_file():
        raise SyncError("数据库副本创建失败")
    return target_db, copied, main_stripped


def strip_qq_header(source: Path, target: Path) -> None:
    size = source.stat().st_size
    if size <= HEADER_SIZE:
        raise SyncError(f"数据库文件过小，无法去掉 {HEADER_SIZE} 字节头: {size} 字节")
    target.parent.mkdir(parents=True, exist_ok=True)
    with source.open("rb") as src, target.open("wb") as dst:
        src.seek(HEADER_SIZE)
        shutil.copyfileobj(src, dst, length=1024 * 1024)


def sql_quote(value: str) -> str:
    return value.replace("'", "''")


def decrypt_database(sqlcipher: Path, encrypted_db: Path, plaintext_db: Path, key: str) -> None:
    if plaintext_db.exists():
        plaintext_db.unlink()
    sql = "\n".join(
        [
            f"PRAGMA key = '{sql_quote(key)}';",
            "PRAGMA cipher_page_size = 4096;",
            "PRAGMA kdf_iter = 4000;",
            "PRAGMA cipher_hmac_algorithm = HMAC_SHA1;",
            "PRAGMA cipher_default_kdf_algorithm = PBKDF2_HMAC_SHA512;",
            f"ATTACH DATABASE '{sql_quote(str(plaintext_db))}' AS plaintext KEY '';",
            "SELECT sqlcipher_export('plaintext');",
            "DETACH DATABASE plaintext;",
            ".quit",
            "",
        ]
    )
    try:
        proc = subprocess.run(
            [str(sqlcipher), str(encrypted_db)],
            input=sql,
            text=True,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
    except OSError as exc:
        raise SyncError(f"无法运行 SQLCipher: {exc}") from exc
    if proc.returncode != 0 or not plaintext_db.exists():
        detail = (proc.stderr or proc.stdout or "").strip()
        raise SyncError(f"数据库解密失败，密钥可能已失效: {detail[:400]}")


def table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    try:
        return {str(row[1]) for row in conn.execute(f"PRAGMA table_info([{table}])")}
    except sqlite3.DatabaseError:
        return set()


def pick(columns: set[str], name: str) -> str:
    return f"[{name}]" if name in columns else "NULL"


def load_uid_mapping(conn: sqlite3.Connection) -> dict[str, str]:
    mapping: dict[str, str] = {}
    columns = table_columns(conn, "nt_uid_mapping_table")
    if not {"48902", "1002"} <= columns:
        return mapping
    try:
        for uid, uin in conn.execute(
            "SELECT [48902], [1002] FROM nt_uid_mapping_table WHERE [48902] IS NOT NULL"
        ):
            if uid and uin:
                mapping[str(uid)] = str(uin)
    except sqlite3.DatabaseError:
        return mapping
    return mapping


def load_contacts(conn: sqlite3.Connection) -> dict[str, str]:
    columns = table_columns(conn, "recent_contact_v3_table")
    if not columns:
        return {}
    title_col = pick(columns, "40090")
    contacts: dict[str, str] = {}
    try:
        rows = conn.execute(
            f"SELECT {pick(columns, '40021')}, {pick(columns, '40027')}, {title_col} "
            "FROM recent_contact_v3_table"
        )
        for code1, code2, title in rows:
            if not title:
                continue
            for code in (code1, code2):
                if code:
                    contacts[str(code)] = str(title)
    except sqlite3.DatabaseError:
        return contacts
    return contacts


def display_name(
    row_name: Any,
    uin: Any,
    uid: Any,
    uid_map: dict[str, str],
    profile_names: dict[str, str] | None = None,
) -> str:
    name = str(row_name).strip() if row_name else ""
    if name and not re.fullmatch(r"\d{5,}", name):
        return name
    names = profile_names or {}
    for key in (str(uin or ""), str(uid or "")):
        if key and names.get(key):
            return names[key]
    if name:
        return name
    mapped = uid_map.get(str(uid)) if uid else None
    return str(uin or mapped or uid or "")


def append_message(
    messages: dict[str, list[dict[str, Any]]],
    conv_id: str,
    message: dict[str, Any],
) -> None:
    messages.setdefault(conv_id, []).append(message)


def describe_columns(names: list[str], values: Iterable[Any]) -> dict[str, Any]:
    """[临时诊断]: 摘出同一行其它 40xxx 列的原始内容，用来定位正文真正落在哪一列。"""
    out: dict[str, Any] = {}
    for name, raw in zip(names, values):
        if not raw:
            continue
        try:
            data = bytes.fromhex(str(raw))
        except (TypeError, ValueError):
            continue
        if not data:
            continue
        out[name] = {
            "len": len(data),
            "hex": data[:160].hex(),
            "utf8": data.decode("utf-8", "ignore")[:200],
            "u16": data.decode("utf-16-le", "ignore")[:200],
        }
    return out


def describe_fields(blob: bytes | None, depth: int = 0, path: str = "") -> list[dict[str, Any]]:
    """[临时诊断]: 递归列出 protobuf 字段路径与可读文本，用于定位引用元素。"""
    if not blob or depth > 4:
        return []
    out: list[dict[str, Any]] = []
    pos = 0
    while pos < len(blob) and len(out) < 80:
        tag, next_pos = read_varint(blob, pos)
        if tag is None or tag == 0:
            pos += 1
            continue
        field = tag >> 3
        wire = tag & 0x7
        pos = next_pos
        if wire == 0:
            _, pos = read_varint(blob, pos)
        elif wire == 1:
            pos += 8
        elif wire == 5:
            pos += 4
        elif wire == 2:
            length, pos2 = read_varint(blob, pos)
            if length is None or length < 0 or pos2 + length > len(blob):
                pos += 1
                continue
            chunk = blob[pos2 : pos2 + length]
            text = decode_utf8_chunk(chunk)
            if text is not None:
                out.append({"path": f"{path}.{field}", "len": length, "text": text[:120]})
            if depth < 4 and length >= 3:
                out.extend(describe_fields(chunk, depth + 1, f"{path}.{field}"))
            pos = pos2 + length
        else:
            pos += 1
    return out


def read_group_messages(
    conn: sqlite3.Connection,
    account: str,
    uid_map: dict[str, str],
    contacts: dict[str, str],
    messages: dict[str, list[dict[str, Any]]],
    media_index: dict[str, str] | None = None,
    media_root: Path | None = None,
) -> dict[str, dict[str, Any]]:
    conversations: dict[str, dict[str, Any]] = {}
    columns = table_columns(conn, "group_msg_table")
    if not columns:
        return conversations
    # [临时诊断]: 已解析的 11 列之外，把其它 40xxx 列也取出来（只在未解析消息里输出）。
    base_names = {"40001", "40002", "40011", "40013", "40020", "40021", "40027", "40033", "40050", "40090", "40800"}
    extra_names = sorted(name for name in columns if name.startswith("40") and name not in base_names)
    extra_select = "".join(f", hex({pick(columns, name)}) AS extra_{name}" for name in extra_names)
    sql = f"""
        SELECT
            {pick(columns, '40001')} AS msg_id,
            {pick(columns, '40002')} AS random_id,
            {pick(columns, '40011')} AS msg_type,
            {pick(columns, '40013')} AS direction,
            {pick(columns, '40020')} AS sender_uid,
            {pick(columns, '40021')} AS group_code_a,
            {pick(columns, '40027')} AS group_code_b,
            {pick(columns, '40033')} AS sender_uin,
            {pick(columns, '40050')} AS ts,
            {pick(columns, '40090')} AS sender_name,
            {pick(columns, '40800')} AS payload{extra_select}
        FROM group_msg_table
        ORDER BY {pick(columns, '40050')} ASC, {pick(columns, '40001')} ASC
    """
    seen: set[str] = set()
    for row in conn.execute(sql):
        msg_id, random_id, msg_type, direction, sender_uid, code_a, code_b, sender_uin, ts, sender_name, payload = row[:11]
        extra_values = row[11:]
        code = str(code_a or code_b or "").strip()
        conv_id = f"g:{code or 'unknown'}"
        # [性能]: 每条载荷只做一次 protobuf 扫描与 latin-1 解码，供下面三个函数复用。
        candidates = extract_candidates(payload)
        raw_payload = payload.decode("latin-1", "ignore") if payload else ""
        text = choose_text(payload, int(msg_type or 0), candidates=candidates)
        kind = classify(int(msg_type or 0), text, payload)
        media_path = media_path_from(
            payload, media_index, media_root, candidates=candidates, raw=raw_payload
        )
        # [UX修复]: 引用卡片行（群号代发、无正文、无媒体）跳过；正文行已单独显示。
        # 实测群号可能出现在 sender_uid / sender_uin / sender_name 任意一列。
        if (
            not text
            and not media_path
            and (
                str(sender_uid or "") == code
                or str(sender_uin or "") == code
                or str(sender_name or "").strip() == code
            )
        ):
            continue
        # [安全修复]: 类型判断失误时，只要本机确实有对应图片，就按图片展示。
        # [UX修复]: 表情消息常被判为 text / other，命中本地 emoji 文件时也要升级为图片。
        if media_path and kind != "image":
            kind = "image"
        uid = str(sender_uid or "")
        uin = str(sender_uin or uid_map.get(uid) or "")
        message_id = str(msg_id or random_id or f"{conv_id}:{ts}:{len(messages.get(conv_id, []))}")
        dedup = f"{conv_id}|{message_id}"
        if dedup in seen:
            continue
        seen.add(dedup)
        seconds = to_seconds(ts)
        # [临时诊断]: 变量就绪后再记录。旧代码在 message_id / seconds 定义前引用，
        # 一旦命中该分支就会抛 NameError 让整次同步失败。
        # [临时诊断]: type=1 且载荷为空的记录是 QQ 的系统占位，没有正文可查；
        # 之前它们挤满了样本上限，把真正需要定位的引用消息挤掉了。
        if (
            DEBUG_ENABLED
            and kind == "other"
            and not text
            and len(DEBUG_UNPARSED) < 400
            and not (int(msg_type or 0) == 1 and not payload)
        ):
            DEBUG_UNPARSED.append(
                {
                    "table": "group_msg_table",
                    "conv": conv_id,
                    "id": message_id,
                    "ts": seconds,
                    "msgType": int(msg_type or 0),
                    "payloadLen": len(payload),
                    "payloadHead": payload[:256].hex(),
                    "candidates": [value[:160] for value in extract_candidates(payload)[:40]],
                    "extras": describe_columns(extra_names, extra_values),
                }
            )
        # [UX修复]: 群聊里的引用卡片/系统占位行（没有发送者、正文、媒体）不再显示成
        # 「群号 / 这条消息的内容没有缓存到本机」；诊断样本仍保留在上面的 DEBUG_UNPARSED 里。
        if not text and not media_path and not uid and not uin and not str(sender_name or "").strip():
            continue
        is_self = bool(account) and uin == account
        append_message(
            messages,
            conv_id,
            {
                "id": message_id,
                "ts": seconds,
                "kind": kind,
                "senderUid": uid,
                "senderUin": uin,
                "senderName": display_name(sender_name, sender_uin, sender_uid, uid_map),
                "self": is_self,
                "text": text,
                "mediaPath": media_path if kind == "image" else "",
            },
        )
        meta = conversations.setdefault(
            conv_id,
            {
                "id": conv_id,
                "kind": "group",
                "title": contacts.get(code) or (f"群 {code}" if code else "未知群聊"),
                "lastTime": 0,
                "messageCount": 0,
            },
        )
        meta["messageCount"] += 1
        meta["lastTime"] = max(meta["lastTime"], seconds)
    return conversations


def read_direct_messages(
    conn: sqlite3.Connection,
    account: str,
    uid_map: dict[str, str],
    contacts: dict[str, str],
    messages: dict[str, list[dict[str, Any]]],
    media_index: dict[str, str] | None = None,
    media_root: Path | None = None,
) -> dict[str, dict[str, Any]]:
    conversations: dict[str, dict[str, Any]] = {}
    columns = table_columns(conn, "c2c_msg_table")
    if not columns:
        return conversations
    sql = f"""
        SELECT
            {pick(columns, '40001')} AS msg_id,
            {pick(columns, '40002')} AS random_id,
            {pick(columns, '40011')} AS msg_type,
            {pick(columns, '40013')} AS direction,
            {pick(columns, '40020')} AS sender_uid,
            {pick(columns, '40021')} AS peer_uid,
            {pick(columns, '40027')} AS peer_uin,
            {pick(columns, '40033')} AS sender_uin,
            {pick(columns, '40050')} AS ts,
            {pick(columns, '40090')} AS sender_name,
            {pick(columns, '40800')} AS payload
        FROM c2c_msg_table
        ORDER BY {pick(columns, '40050')} ASC, {pick(columns, '40001')} ASC
    """
    seen: set[str] = set()
    for row in conn.execute(sql):
        msg_id, random_id, msg_type, direction, sender_uid, peer_uid, peer_uin, sender_uin, ts, sender_name, payload = row
        peer = str(peer_uin or uid_map.get(str(peer_uid or "")) or peer_uid or "").strip()
        conv_id = f"c:{peer or 'unknown'}"
        # [性能]: 每条载荷只做一次 protobuf 扫描与 latin-1 解码，供下面三个函数复用。
        candidates = extract_candidates(payload)
        raw_payload = payload.decode("latin-1", "ignore") if payload else ""
        text = choose_text(payload, int(msg_type or 0), candidates=candidates)
        kind = classify(int(msg_type or 0), text, payload)
        media_path = media_path_from(
            payload, media_index, media_root, candidates=candidates, raw=raw_payload
        )
        # [安全修复]: 类型判断失误时，只要本机确实有对应图片，就按图片展示。
        if media_path and kind == "text":
            kind = "image"
        uid = str(sender_uid or "")
        uin = str(sender_uin or uid_map.get(uid) or "")
        message_id = str(msg_id or random_id or f"{conv_id}:{ts}:{len(messages.get(conv_id, []))}")
        dedup = f"{conv_id}|{message_id}"
        if dedup in seen:
            continue
        seen.add(dedup)
        seconds = to_seconds(ts)
        is_self = bool(account) and uin == account
        append_message(
            messages,
            conv_id,
            {
                "id": message_id,
                "ts": seconds,
                "kind": kind,
                "senderUid": uid,
                "senderUin": uin,
                "senderName": display_name(sender_name, sender_uin, sender_uid, uid_map),
                "self": is_self,
                "text": text,
                "mediaPath": media_path if kind == "image" else "",
            },
        )
        meta = conversations.setdefault(
            conv_id,
            {
                "id": conv_id,
                "kind": "direct",
                "title": contacts.get(peer) or (f"会话 {peer}" if peer else "未知私聊"),
                "lastTime": 0,
                "messageCount": 0,
            },
        )
        meta["messageCount"] += 1
        meta["lastTime"] = max(meta["lastTime"], seconds)
    return conversations


def run_sqlcipher_query(
    sqlcipher: Path,
    encrypted_db: Path,
    key: str,
    query: str,
    timeout: int = 120,
) -> list[list[str]]:
    """直接查询剥头后的加密库：大库导出整份明文容易在坏页处中断，按 rowid 倒序取样更稳。"""
    sql = "\n".join(
        [
            f"PRAGMA key = '{sql_quote(key)}';",
            "PRAGMA cipher_page_size = 4096;",
            "PRAGMA kdf_iter = 4000;",
            "PRAGMA cipher_hmac_algorithm = HMAC_SHA1;",
            "PRAGMA cipher_default_kdf_algorithm = PBKDF2_HMAC_SHA512;",
            ".mode list",
            ".separator |",
            query,
            ".quit",
            "",
        ]
    )
    try:
        proc = subprocess.Popen(
            [str(sqlcipher), str(encrypted_db)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
    except OSError as exc:
        raise SyncError(f"无法运行 SQLCipher: {exc}") from exc
    # [性能]: 逐行读输出，避免 capture_output 一次性吃下几十 MB；
    # 全量同步时内存峰值高会触发换页，整台机器（含面板）都会跟着卡。
    rows: list[list[str]] = []

    def drain() -> None:
        if not proc.stdout:
            return
        for raw in proc.stdout:
            line = raw.rstrip("\r\n")
            if not line or line == "ok":
                continue
            rows.append(line.split("|"))

    reader = threading.Thread(target=drain, daemon=True)
    reader.start()
    try:
        if proc.stdin:
            proc.stdin.write(sql)
            proc.stdin.close()
    except OSError as exc:
        proc.kill()
        raise SyncError(f"写入查询失败: {exc}") from exc
    reader.join(timeout)
    if reader.is_alive():
        proc.kill()
        proc.wait()
        raise SyncError(f"数据库查询超时（{timeout}s）")
    code = proc.wait()
    stderr_text = proc.stderr.read() if proc.stderr else ""
    if code != 0:
        detail = (stderr_text or "").strip()
        raise SyncError(f"数据库查询失败，密钥可能已失效: {detail[:400]}")
    return rows


VERIFY_SAMPLE_BYTES = 8 * 1024 * 1024


def verify_database_key(sqlcipher: Path, db_dir: Path, key: str, work_dir: Path) -> None:
    """用候选密钥试读库头附近的页，验证 key 是否可用。

    QQ 主库有 1024 字节自定义头，SQLCipher 无法跳读，因此复制前 8 MiB 后再查询
    sqlite_master；相比整库复制与明文导出，写入量小得多。
    """
    source_db = db_dir / DB_BASENAME
    if not source_db.is_file():
        raise SyncError(f"数据库不存在: {source_db}")
    try:
        total = source_db.stat().st_size - HEADER_SIZE
    except OSError as exc:
        raise SyncError(f"读取数据库失败（QQ 可能正占用文件）: {exc}") from exc
    sample_size = min(VERIFY_SAMPLE_BYTES, total)
    sample_size -= sample_size % 4096
    if sample_size < 4096:
        raise SyncError("数据库文件过小，无法验证密钥")
    work_dir.mkdir(parents=True, exist_ok=True)
    sample = work_dir / "nt_msg.verify.db"
    try:
        with source_db.open("rb") as src, sample.open("wb") as dst:
            src.seek(HEADER_SIZE)
            remaining = sample_size
            while remaining > 0:
                chunk = src.read(min(1024 * 1024, remaining))
                if not chunk:
                    break
                dst.write(chunk)
                remaining -= len(chunk)
    except OSError as exc:
        raise SyncError(f"复制数据库失败（QQ 可能正占用文件）: {exc}") from exc
    try:
        try:
            run_sqlcipher_query(sqlcipher, sample, key, "SELECT count(*) FROM sqlite_master;", timeout=30)
        except SyncError as exc:
            # 截断样本可能触发 malformed；无法据此判定密钥错误时交给完整同步复核。
            if "malformed" in str(exc).lower():
                return
            raise
    finally:
        try:
            sample.unlink()
        except OSError:
            pass


def hex_int(value: str) -> int:
    if not value:
        return 0
    # QQ 把这些 id / 时间列存成 TEXT，hex() 得到的是数字字符串的 ASCII 编码；
    # 直接按 16 进制解析会把 "1796292574" 变成巨大的错误整数。
    text = hex_text(value)
    if text:
        try:
            return int(text)
        except ValueError:
            pass
    try:
        return int(value, 16)
    except ValueError:
        return 0


def hex_text(value: str) -> str:
    if not value:
        return ""
    try:
        return bytes.fromhex(value).decode("utf-8", "replace").strip("\x00\r\n\t ")
    except ValueError:
        return ""


def read_sqlcipher_columns(sqlcipher: Path, encrypted_db: Path, key: str, table: str) -> set[str]:
    """读取加密库中的表结构；表缺失或查询失败时返回空集合。"""
    try:
        rows = run_sqlcipher_query(
            sqlcipher,
            encrypted_db,
            key,
            f"PRAGMA table_info({table});",
        )
    except SyncError:
        return set()
    return {row[1].strip() for row in rows if len(row) > 1 and row[1].strip()}


def load_contact_titles(sqlcipher: Path, encrypted_db: Path, key: str) -> dict[str, str]:
    """[修复]: QQ 版本调整列集合时不能拖垮整次同步。

    先校验 recent_contact_v3_table 的列是否存在，缺列或查询失败都降级为空映射，
    只影响会话标题，消息列表仍能正常输出。
    """
    columns = read_sqlcipher_columns(sqlcipher, encrypted_db, key, "recent_contact_v3_table")
    id_columns = [name for name in ("40021", "40027") if name in columns]
    if "40094" not in columns or not id_columns:
        return {}
    select = ", ".join(f"hex([{name}])" for name in id_columns + ["40094"])
    try:
        rows = run_sqlcipher_query(
            sqlcipher,
            encrypted_db,
            key,
            f"SELECT {select} FROM recent_contact_v3_table;",
        )
    except SyncError:
        return {}
    contacts: dict[str, str] = {}
    for row in rows:
        if len(row) < len(id_columns) + 1:
            continue
        # 40094 是会话备注 / 群名；40090 往往是最后一条消息摘要，不能当名称用。
        title = hex_text(row[-1])
        if not title:
            continue
        for raw in row[:-1]:
            code = hex_int(raw)
            if code:
                contacts[str(code)] = title
    return contacts


def load_group_names(
    sqlcipher: Path,
    db_dir: Path,
    key: str,
    work_dir: Path,
) -> dict[str, str]:
    """group_info.db 的 group_list 表给出权威群名：60001 = 群号，60007 = 群名。"""
    source = Path(db_dir) / "group_info.db"
    if not source.is_file():
        return {}
    stripped = work_dir / "group_info.sqlcipher.db"
    try:
        strip_qq_header(source, stripped)
        rows = run_sqlcipher_query(
            sqlcipher,
            stripped,
            key,
            "SELECT hex([60001]), hex([60007]) FROM group_list;",
        )
    except SyncError:
        return {}
    names: dict[str, str] = {}
    for row in rows:
        if len(row) < 2:
            continue
        code = hex_int(row[0])
        name = hex_text(row[1])
        if code and name:
            names[str(code)] = name
    return names


def load_profile_names(
    sqlcipher: Path,
    db_dir: Path,
    key: str,
    work_dir: Path,
) -> dict[str, str]:
    """profile_info.db 的 profile_info_v6：1000 = uid，1002 = uin，20002 = 昵称。"""
    source = Path(db_dir) / "profile_info.db"
    if not source.is_file():
        return {}
    stripped = work_dir / "profile_info.sqlcipher.db"
    try:
        strip_qq_header(source, stripped)
        rows = run_sqlcipher_query(
            sqlcipher,
            stripped,
            key,
            "SELECT hex([1000]), hex([1002]), hex([20002]) FROM profile_info_v6 "
            "WHERE [20002] IS NOT NULL;",
        )
    except SyncError:
        return {}
    names: dict[str, str] = {}
    for row in rows:
        if len(row) < 3:
            continue
        uid = hex_text(row[0])
        uin = hex_int(row[1])
        name = hex_text(row[2])
        if not name:
            continue
        if uid:
            names[uid] = name
        if uin:
            names[str(uin)] = name
    return names


def load_names_cached(
    cache_path: Path | None,
    source: Path,
    loader: Callable[[], dict[str, str]],
) -> dict[str, str]:
    """[性能]: 群名与名片变动很少，按源库 size+mtime 缓存结果。

    旧流程每次同步都要把 group_info.db（约 29 MB）、profile_info.db（约 41 MB）
    再复制一份去剥头，然后各起一次 sqlcipher；缓存命中后这两步都省掉。
    """
    signature = ""
    try:
        info = source.stat()
        signature = f"{info.st_size}:{info.st_mtime_ns}"
    except OSError:
        signature = ""
    if cache_path and signature:
        try:
            cached = json.loads(cache_path.read_text("utf-8"))
        except (OSError, ValueError):
            cached = None
        if isinstance(cached, dict) and cached.get("sig") == signature:
            names = cached.get("names")
            if isinstance(names, dict) and names:
                return {str(key): str(value) for key, value in names.items()}
    names = loader()
    if cache_path and signature and names:
        try:
            cache_path.parent.mkdir(parents=True, exist_ok=True)
            cache_path.write_text(
                json.dumps({"sig": signature, "names": names}, ensure_ascii=False),
                "utf-8",
            )
        except OSError:
            pass
    return names


def build_view_from_encrypted(
    sqlcipher: Path,
    encrypted_db: Path,
    key: str,
    account: str,
    sample: int,
    per_conversation: int,
    db_dir: Path,
    conversation_filter: str | None = None,
    include_extras: bool = False,
    media_cache_dir: Path | None = None,
    base_view: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], int]:
    contacts = load_contact_titles(sqlcipher, encrypted_db, key)
    cache_root = Path(media_cache_dir) if media_cache_dir else None
    group_names = load_names_cached(
        cache_root / "group-names.json" if cache_root else None,
        Path(db_dir) / "group_info.db",
        lambda: load_group_names(sqlcipher, db_dir, key, encrypted_db.parent),
    )
    profile_names = load_names_cached(
        cache_root / "profile-names.json" if cache_root else None,
        Path(db_dir) / "profile_info.db",
        lambda: load_profile_names(sqlcipher, db_dir, key, encrypted_db.parent),
    )
    DEBUG_UNPARSED.clear()
    if DEBUG_ENABLED:
        # [临时诊断]: 列出本地库的全部表名，确认表情回应（reaction）的存储位置。
        try:
            table_names = [
                row[0].strip()
                for row in run_sqlcipher_query(
                    sqlcipher,
                    encrypted_db,
                    key,
                    "SELECT name FROM sqlite_master WHERE type='table';",
                )
                if row and row[0].strip()
            ]
            DEBUG_UNPARSED.append({"table": "schema", "tables": table_names})
        except SyncError:
            pass
    # [安全修复]: 只读扫描本机图片缓存，建立 md5 索引；不联网、不写回 QQ 目录。
    media_index = build_media_index(db_dir, media_cache_dir)
    messages: dict[str, list[dict[str, Any]]] = {}
    # [UX修复]: 引用卡片行先缓存，挂到下一条正文消息上一起渲染。
    pending_quotes: dict[str, dict[str, str]] = {}
    conversations: dict[str, dict[str, Any]] = {}
    columns = "[40001],[40002],[40011],[40013],[40020],[40021],[40027],[40033],[40050],[40090],[40800]"
    # [性能]: rowid 放第一列，用于记录增量同步水位。
    hex_columns = "rowid," + ",".join(f"hex({name})" for name in columns.split(","))
    # [临时诊断]: 已解析列之外的 40xxx 列也一起取，未解析消息里输出它们的原始内容。
    base_names = {"40001", "40002", "40011", "40013", "40020", "40021", "40027", "40033", "40050", "40090", "40800"}
    limit = max(1, int(sample))
    seen: set[str] = set()
    # [正确性]: QQ 的 rowid 是消息 id 派生的大整数，并不按时间单调递增，
    # 用「rowid 大于水位」做增量会漏掉 id 更小的新消息。这里仍然读取同样的
    # 2 万行样本，但跳过「已存在且较早」消息的载荷解析，结果与全量一致。
    old_keys: set[str] = set()
    old_last_ts = 0
    if base_view:
        for old_conv, old_items in (base_view.get("messages") or {}).items():
            if not isinstance(old_items, list):
                continue
            for old_item in old_items:
                if not isinstance(old_item, dict):
                    continue
                old_keys.add(f"{old_conv}|{old_item.get('id')}")
                old_last_ts = max(old_last_ts, int(old_item.get("ts") or 0))
    max_ts = 0

    filter_kind = ""
    filter_code = ""
    if conversation_filter:
        head, _, tail = str(conversation_filter).partition(":")
        if head in ("g", "c") and re.fullmatch(r"[0-9A-Za-z_-]{1,32}", tail or ""):
            filter_kind = head
            filter_code = tail

    # [修复]: 单会话同步记录扫描进度，收尾时回传面板，避免「样本内没有消息」掩盖扫描被上限截断。
    scan_progress: dict[str, Any] = {"cap": 0, "scanned": 0, "truncated": False}
    for table, kind in (("group_msg_table", "group"), ("c2c_msg_table", "direct")):
        if filter_kind and filter_kind != ("g" if kind == "group" else "c"):
            # 单会话同步只读对应表；用 rowid 倒序取样可避开坏页，不能对整表做 WHERE 扫描。
            continue
        try:
            # [临时诊断]: 这里没有持久 sqlite3 连接，列名要通过 PRAGMA 查询拿到；
            # 之前误用了不存在的 conn，导致 NameError 让整次同步失败。
            table_columns_set: set[str] = set()
            if include_extras:
                try:
                    for info in run_sqlcipher_query(
                        sqlcipher, encrypted_db, key, f"PRAGMA table_info({table});"
                    ):
                        if len(info) > 1 and info[1].strip():
                            table_columns_set.add(info[1].strip())
                except SyncError:
                    table_columns_set = set()
            extra_names = (
                sorted(
                    name
                    for name in table_columns_set
                    if name.startswith("40") and name not in base_names
                )
                if include_extras
                else []
            )
            extra_select = "".join(
                f", hex({pick(table_columns_set, name)}) AS extra_{name}" for name in extra_names
            )
            # [修复]: 单会话同步改用 rowid 游标分页，逐批向前取到命中或扫描上限，
            # 避免目标会话不在最近样本时永远取不到更早的记录。
            batch_size = limit
            scan_cap = batch_size if not conversation_filter else batch_size * 10
            if conversation_filter:
                scan_progress["cap"] = scan_cap
            # [修复]: per_conversation 为 0（不限）时不在命中数处提前停止，交给扫描上限兜底。
            target_hits = max(0, int(per_conversation or 0)) if conversation_filter else 0
            row_errors: list[SyncError] = []

            def iter_rows():
                cursor = None
                scanned = 0
                while True:
                    where = "" if cursor is None else f" WHERE rowid < {int(cursor)}"
                    try:
                        batch_rows = run_sqlcipher_query(
                            sqlcipher,
                            encrypted_db,
                            key,
                            f"SELECT {hex_columns}{extra_select} FROM {table}{where} ORDER BY rowid DESC LIMIT {batch_size};",
                        )
                    except SyncError as exc:
                        # direct 表查询失败沿旧逻辑跳过；group 表让整次同步失败。
                        if kind == "direct":
                            return
                        row_errors.append(exc)
                        return
                    if not batch_rows:
                        return
                    scanned += len(batch_rows)
                    if conversation_filter:
                        scan_progress["scanned"] = scanned
                    try:
                        cursor = int(str(batch_rows[-1][0]).strip())
                    except (TypeError, ValueError):
                        cursor = None
                    for batch_row in batch_rows:
                        yield batch_row
                    if cursor is None:
                        return
                    if len(batch_rows) < batch_size:
                        return
                    if scanned >= scan_cap:
                        if conversation_filter:
                            scan_progress["truncated"] = True
                        return
        except SyncError:
            if kind == "direct":
                continue
            raise
        hit_count = 0
        for row in iter_rows():
            if len(row) < 12:
                continue
            extra_values = row[12:]
            msg_id = hex_int(row[1]) or hex_int(row[2])
            # [正确性]: 40001/40002 都为空时 msg_id 为 0，不能拿它当去重键；
            # rowid 未套 hex()，是十进制文本，用 int() 解析后与秒级时间组成稳定兜底 id。
            rowid = int(str(row[0]).strip()) if str(row[0]).strip().isdigit() else 0
            msg_type = hex_int(row[3])
            sender_uid = hex_text(row[5])
            code_a = hex_int(row[6])
            code_b = hex_int(row[7])
            sender_uin = hex_int(row[8])
            seconds = to_seconds(hex_int(row[9]))
            sender_name = hex_text(row[10])
            payload = bytes.fromhex(row[11]) if row[11] else b""
            code = str(code_a or code_b or "").strip()
            peer = str(code_b or code_a or "").strip()
            if kind == "group" and not code:
                # 群号缺失的多为无归属系统消息，没有正文，直接跳过，避免出现 g:unknown。
                continue
            conv_id = f"g:{code or 'unknown'}" if kind == "group" else f"c:{peer or sender_uid or 'unknown'}"
            if conversation_filter and conv_id != conversation_filter:
                continue
            message_id = str(msg_id) if msg_id else f"{conv_id}:{seconds}:{rowid}"
            dedup = f"{conv_id}|{message_id}"
            if dedup in seen:
                continue
            seen.add(dedup)
            if seconds > max_ts:
                max_ts = seconds
            # [性能]: 已存在且早于上次结果十分钟的消息不再解析载荷；
            # 最近十分钟仍重新解析，保证图片缓存路径等能被修正。
            if old_keys and seconds < old_last_ts - 600 and dedup in old_keys:
                continue
            candidates = extract_candidates(payload)
            raw_payload = payload.decode("latin-1", "ignore") if payload else ""
            text = choose_text(payload, msg_type, candidates=candidates)
            media_path = media_path_from(
                payload, media_index, db_dir.parent, candidates=candidates, raw=raw_payload
            )
            # [UX修复]: 引用信息可能单独成行（type=5 空正文），也可能内嵌在正文行里。
            # 40800 的结构：45101 是正文片段，47423 是引用子消息；按字段归属判断，
            # 不再靠文本长度猜，避免把正文和引用摘要对调。
            quote = None
            if kind == "group":
                if not text and not media_path and int(msg_type or 0) == 5:
                    # 卡片行：先还原成「被引用者 + 摘要/缩略图」，挂到下一条正文消息上。
                    quote = extract_quote(payload, sender_uid, profile_names, media_index, db_dir.parent)
                    if DEBUG_ENABLED and len(DEBUG_UNPARSED) < 1200:
                        DEBUG_UNPARSED.append(
                            {
                                "table": table,
                                "conv": conv_id,
                                "id": str(msg_id or message_id or dedup),
                                "ts": seconds,
                                "msgType": int(msg_type or 0),
                                "payloadLen": len(payload),
                                "senderUid": str(sender_uid or ""),
                                "senderUin": str(sender_uin or ""),
                                "senderName": str(sender_name or ""),
                                "payloadHead": payload[:512].hex(),
                                "candidates": [value[:160] for value in extract_candidates(payload)[:40]],
                                "quote": quote,
                                "extras": describe_columns(extra_names, extra_values),
                            }
                        )
                    if quote:
                        pending_quotes[conv_id] = quote
                        continue
                    if (
                        str(sender_uid or "") == code
                        or str(sender_uin or "") == code
                        or str(sender_name or "").strip() == code
                    ):
                        continue
                elif payload:
                    body_texts, reply, uids = parse_40800(payload)
                    if reply:
                        quote = build_quote_from_reply(
                            reply, uids, profile_names, media_index, db_dir.parent
                        )
                    # [UX修复]: 正文按 45101 元素顺序拼接，@ 提及与正文都能保留。
                    joined = " ".join(item.strip() for item in body_texts if item.strip()).strip()
                    if joined:
                        text = joined
            # [UX修复]: 经典表情消息只有 face id，没有 45101 正文；
            # 不替换的话会把载荷字节显示成「ȼۜk」这类乱码。
            if not text or looks_like_noise_text(text):
                face_text = face_text_from(payload)
                if face_text:
                    text = face_text
            if not quote:
                # [UX修复]: 把 @ 提及的昵称拼回正文（uid 反查名片）。
                text = append_at_mention(
                    text, payload, sender_uid, profile_names, kind, raw=raw_payload
                )
            msg_kind = classify(msg_type, text)
            # [UX修复]: QQ 的「表情回应 / 系统事件」是一行 msgType=1、无载荷的空记录，
            # 本地没有可还原的正文，旧逻辑会把它渲染成「这条消息的内容没有缓存到本机」。
            if int(msg_type or 0) == 1 and not payload and not text and not media_path:
                continue
            # [临时诊断]: 采样会递归解析 protobuf，默认关闭以免拖慢同步。
            if DEBUG_ENABLED:
                # 只抓最近 2 小时这个窗口，确保采样覆盖刚反馈的消息。
                if (
                    code == "910298558"
                    and payload
                    and seconds >= int(dt.datetime.now().timestamp()) - 7200
                    and len(DEBUG_UNPARSED) < 3000
                ):
                    DEBUG_UNPARSED.append(
                        {
                            "table": table,
                            "conv": conv_id,
                            "id": str(msg_id or message_id or dedup),
                            "ts": seconds,
                            "msgType": int(msg_type or 0),
                            "payloadLen": len(payload),
                            "senderName": str(sender_name or ""),
                            "text": str(text or "")[:200],
                            "kind": msg_kind,
                            "quote": quote,
                            "payloadHead": payload[:1024].hex(),
                            "candidates": [
                                value[:160] for value in extract_candidates(payload)[:40]
                            ],
                            "fields": describe_fields(payload),
                            "extras": describe_columns(extra_names, extra_values),
                        }
                    )
                # 只抓这个群里"没有正文"的行，确认群号到底存在哪一列。
                if not text and code == "910298558" and len(DEBUG_UNPARSED) < 300:
                    DEBUG_UNPARSED.append(
                        {
                            "table": table,
                            "conv": conv_id,
                            "id": str(msg_id or message_id or dedup),
                            "ts": seconds,
                            "msgType": int(msg_type or 0),
                            "payloadLen": len(payload),
                            "senderUid": str(sender_uid or ""),
                            "senderUin": str(sender_uin or ""),
                            "senderName": str(sender_name or ""),
                            "payloadHead": payload[:256].hex(),
                            "extras": describe_columns(extra_names, extra_values),
                        }
                    )
            # [安全修复]: 类型判断失误时，只要本机确实有对应图片，就按图片展示。
            if media_path and msg_kind == "text":
                msg_kind = "image"
            # [UX修复]: 图片/表情消息的正文常是载荷碎片（如 Vj:Js/q），
            # 不含汉字就不当文字保留，避免污染本地搜索与配文。
            if msg_kind == "image" and text and not re.search(r"[\u4e00-\u9fff]", text):
                text = ""
            # [临时诊断]: 跳过 type=1 的空载荷系统占位，避免挤占样本。
            if (
                DEBUG_ENABLED
                and msg_kind == "other"
                and not text
                and len(DEBUG_UNPARSED) < 400
                and not (int(msg_type or 0) == 1 and not payload)
            ):
                DEBUG_UNPARSED.append(
                    {
                        "table": table,
                        "conv": conv_id,
                        "id": f"{conv_id}:{seconds}:{len(messages.get(conv_id, []))}",
                        "ts": seconds,
                        "msgType": int(msg_type or 0),
                        "payloadLen": len(payload),
                        "payloadHead": payload[:256].hex(),
                        "candidates": [value[:160] for value in extract_candidates(payload)[:40]],
                        "extras": describe_columns(extra_names, extra_values),
                    }
                )
            uin = str(sender_uin or "")
            is_self = bool(account) and uin == account
            message_payload = {
                "id": message_id,
                "ts": seconds,
                "kind": msg_kind,
                "senderUid": sender_uid,
                "senderUin": uin,
                "senderName": display_name(sender_name, sender_uin, sender_uid, {}, profile_names),
                "self": is_self,
                "text": text,
                "mediaPath": media_path if msg_kind == "image" else "",
            }
            # [UX修复]: 引用块只在卡片行与正文相邻时挂载，避免串到后续无关消息。
            pending = pending_quotes.pop(conv_id, None)
            if pending and not quote:
                quote = pending
            if quote:
                message_payload["quote"] = quote
            append_message(messages, conv_id, message_payload)
            if conv_id not in conversations:
                if kind == "group":
                    # 群名只认 group_info.db 的 group_list，避免把最后一条消息摘要或发送者昵称当成群名。
                    title = group_names.get(code)
                else:
                    title = profile_names.get(peer) or contacts.get(peer)
                default_title = f"群 {code}" if kind == "group" and code else f"会话 {peer or sender_uid}"
                conversations[conv_id] = {
                    "id": conv_id,
                    "kind": kind,
                    "title": title or default_title,
                    "lastTime": 0,
                    "messageCount": 0,
                }
            # [修复]: 单会话分页取到足够消息后停止继续向前扫描。
            hit_count += 1
            if target_hits and hit_count >= target_hits:
                break

        # [修复]: 分页查询途中出错时，按原有语义让本次同步失败（direct 表已单独忽略）。
        if row_errors:
            raise row_errors[0]

    # [性能]: 增量同步把本次新解析的消息并到上次结果上，历史消息不必重新解析。
    if base_view:
        base_messages = base_view.get("messages")
        if isinstance(base_messages, dict):
            for conv_id, items in base_messages.items():
                if not isinstance(items, list):
                    continue
                messages.setdefault(conv_id, []).extend(
                    item for item in items if isinstance(item, dict)
                )
        base_conversations = base_view.get("conversations")
        if isinstance(base_conversations, list):
            for meta in base_conversations:
                if not isinstance(meta, dict):
                    continue
                old_id = str(meta.get("id") or "")
                if old_id and old_id not in conversations:
                    conversations[old_id] = dict(meta)

    for conv_id, items in list(messages.items()):
        items.sort(key=lambda item: (item["ts"], item["id"]))
        # [正确性]: 增量与旧结果合并时可能重叠，按消息 id 去重并保留本次解析的副本。
        if len(items) > 1:
            seen_ids: set[str] = set()
            deduped: list[dict[str, Any]] = []
            for item in items:
                message_key = str(item.get("id") or "")
                if message_key and message_key in seen_ids:
                    continue
                if message_key:
                    seen_ids.add(message_key)
                deduped.append(item)
            items = deduped
        # [UX修复]: 回填必须在整会话消息排好序之后做，否则被引用消息晚于引用方被处理，
        # 找不到「同作者以该正文结尾的 @ 消息」。
        # 名片表偶尔缺人（非好友、群临时成员），这里再补一层「会话内 uin -> 昵称」映射。
        session_names = {
            str(item.get("senderUin") or ""): str(item.get("senderName") or "")
            for item in items
            if item.get("senderUin") and item.get("senderName")
        }
        session_names.update(profile_names)
        for item in items:
            quote = item.get("quote")
            if not isinstance(quote, dict):
                continue
            quote = backfill_quote_at(
                quote,
                items,
                item.get("senderUid") or "",
                int(item.get("ts") or 0),
            )
            quote["text"] = resolve_at_uins(str(quote.get("text") or ""), session_names)
            item["quote"] = quote
        if per_conversation and per_conversation > 0:
            items = items[-per_conversation:]
        messages[conv_id] = items
        meta = conversations.get(conv_id)
        if meta is not None:
            meta["messageCount"] = len(items)
            meta["lastTime"] = items[-1]["ts"] if items else 0
            if meta.get("kind") == "direct":
                # c2c 的 40021/40027 是内部会话 id（如 379），不是 QQ 号；
                # 从非本人消息的发送者资料里反查真实昵称。
                for item in reversed(items):
                    if item.get("self"):
                        continue
                    name = profile_names.get(item.get("senderUid") or "") or profile_names.get(
                        item.get("senderUin") or ""
                    )
                    if name:
                        meta["title"] = name
                        break
        else:
            conversations[conv_id] = {
                "id": conv_id,
                "kind": "group" if conv_id.startswith("g:") else "direct",
                "title": conv_id.split(":", 1)[-1],
                "lastTime": items[-1]["ts"] if items else 0,
                "messageCount": len(items),
            }

    ordered = sorted(
        conversations.values(),
        key=lambda item: (item["lastTime"], item["messageCount"]),
        reverse=True,
    )
    text_messages = sum(1 for items in messages.values() for item in items if item["kind"] == "text")
    stats: dict[str, Any] = {
        "conversations": len(ordered),
        "messages": sum(item["messageCount"] for item in ordered),
        "textMessages": text_messages,
        "sampled": True,
        "sampleLimit": limit,
    }
    if conversation_filter:
        stats["scan"] = dict(scan_progress)
    return {
        "version": 1,
        "generatedAt": iso_now(),
        "account": account,
        "stats": stats,
        "conversations": ordered,
        "messages": messages,
    }, max_ts


def build_view(
    plaintext_db: Path,
    account: str,
    media_index: dict[str, str] | None = None,
    media_root: Path | None = None,
) -> dict[str, Any]:
    conn = sqlite3.connect(f"file:{plaintext_db.as_posix()}?mode=ro", uri=True)
    try:
        uid_map = load_uid_mapping(conn)
        contacts = load_contacts(conn)
        messages: dict[str, list[dict[str, Any]]] = {}
        conversations: dict[str, dict[str, Any]] = {}
        conversations.update(read_group_messages(conn, account, uid_map, contacts, messages, media_index, media_root))
        conversations.update(read_direct_messages(conn, account, uid_map, contacts, messages, media_index, media_root))
    finally:
        conn.close()

    for conv_id, items in messages.items():
        items.sort(key=lambda item: (item["ts"], item["id"]))
        messages[conv_id] = items

    ordered = sorted(
        conversations.values(),
        key=lambda item: (item["lastTime"], item["messageCount"]),
        reverse=True,
    )
    total_messages = sum(item["messageCount"] for item in ordered)
    text_messages = sum(
        1 for items in messages.values() for item in items if item["kind"] == "text"
    )
    return {
        "version": 1,
        "generatedAt": iso_now(),
        "account": account,
        "stats": {
            "conversations": len(ordered),
            "messages": total_messages,
            "textMessages": text_messages,
        },
        "conversations": ordered,
        "messages": messages,
    }


def write_json_atomic(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    os.replace(temp, path)


def load_sync_state(path: Path) -> dict[str, Any]:
    """[性能]: 增量同步的水位；文件缺失或损坏时返回空字典，按全量处理。"""
    try:
        data = json.loads(path.read_text("utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    # 水位必须是能转成整数的 rowid / 时间戳，手改坏时直接丢弃，避免同步中断。
    rowids = data.get("rowids")
    if isinstance(rowids, dict):
        cleaned: dict[str, int] = {}
        for key, value in rowids.items():
            try:
                cleaned[str(key)] = int(value)
            except (TypeError, ValueError):
                continue
        data["rowids"] = cleaned
    else:
        data["rowids"] = {}
    try:
        data["lastTs"] = int(data.get("lastTs") or 0)
    except (TypeError, ValueError):
        data["lastTs"] = 0
    return data


def write_sync_state(path: Path, payload: dict[str, Any]) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_suffix(path.suffix + ".tmp")
        temp.write_text(json.dumps(payload, ensure_ascii=False), "utf-8")
        os.replace(temp, path)
    except OSError:
        pass


def resolve_sqlcipher(preferred: str | None, script_dir: Path) -> Path:
    """定位 SQLCipher 可执行文件。

    Windows 使用插件自带的 sidecar/sqlcipher/sqlcipher.exe；
    macOS 需要用户自行安装（brew install sqlcipher），依次尝试命令名与常见路径。
    """
    candidates: list[Path] = []
    if preferred:
        # 允许传路径或命令名（如 macOS 下直接传 "sqlcipher"）。
        if os.path.sep in preferred or (os.altsep and os.altsep in preferred):
            candidates.append(Path(preferred).expanduser())
        resolved = shutil.which(preferred)
        if resolved:
            candidates.append(Path(resolved))
    if sys.platform == "win32":
        candidates.append(script_dir / "sqlcipher" / "sqlcipher.exe")
    env_value = os.environ.get("SQLCIPHER")
    if env_value:
        candidates.append(Path(env_value).expanduser())
    if sys.platform == "darwin":
        # GUI 宿主的 PATH 不含 Homebrew 目录，显式尝试常见安装位置。
        for item in ("/opt/homebrew/bin/sqlcipher", "/usr/local/bin/sqlcipher", "/opt/local/bin/sqlcipher"):
            candidates.append(Path(item))
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    found = shutil.which("sqlcipher")
    if found:
        return Path(found)
    if sys.platform == "darwin":
        raise SyncError(
            "未找到 sqlcipher：macOS 请先执行「brew install sqlcipher」安装，"
            "或用环境变量 SQLCIPHER 指定路径。"
        )
    raise SyncError("未找到 sqlcipher.exe：请确认插件目录下的 sidecar/sqlcipher 组件完整")


def lower_process_priority() -> None:
    """[性能]: 同步会压满 CPU 与磁盘，把本进程降到面板之下，界面才不会卡。

    子进程（sqlcipher）默认继承父进程的优先级类，因此这里设置一次即可。
    """
    try:
        if os.name == "nt":
            import ctypes

            below_normal_priority_class = 0x00004000
            handle = ctypes.windll.kernel32.GetCurrentProcess()
            ctypes.windll.kernel32.SetPriorityClass(handle, below_normal_priority_class)
        else:
            os.nice(10)
    except Exception:  # noqa: BLE001 - 调整失败不影响同步结果
        pass


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="只读同步 QQ NT 聊天记录。")
    parser.add_argument("--db-dir", help="包含 nt_msg.db 的目录；不传时自动检测")
    parser.add_argument("--account", default="", help="QQ 号，用于自动定位目录与判断本人消息")
    parser.add_argument("--outdir", required=True, help="插件数据输出目录")
    # [临时诊断]: 单会话同步的 --outdir 是临时目录（同步结束会被删除），
    # 诊断文件必须另写到插件持久目录，否则永远读不到。
    parser.add_argument("--debug-out", help="诊断文件输出目录；默认与 --outdir 相同")
    parser.add_argument("--sqlcipher", help="SQLCipher 路径或命令名；默认使用插件 sidecar 内的构建（macOS 用 brew 安装的 sqlcipher）")
    parser.add_argument("--key", help="数据库密钥；优先从环境变量 QQ_VIEW_KEY 读取")
    parser.add_argument("--max-messages", type=int, default=500, help="每个会话最多保留的消息数，0 表示不限")
    parser.add_argument("--sample", type=int, default=20000, help="每个消息表按 rowid 倒序读取的样本上限")
    parser.add_argument("--conversation", help="只同步指定会话，如 g:910298558 或 c:379")
    parser.add_argument("--verify-key", action="store_true", help="只验证密钥能否解密当前数据库，不执行同步")
    parser.add_argument(
        "--extras",
        action="store_true",
        help="额外读取诊断用的 40xxx 列（会显著增加查询体积，仅在排查时使用）",
    )
    parser.add_argument("--keep-work", action="store_true", help="保留解密中间文件，便于排查")
    parser.add_argument(
        "--full",
        action="store_true",
        help="忽略增量水位，强制重新解析整库样本",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    # [性能]: 先降优先级，复制与解密全程让路给面板，避免同步期间整机卡顿。
    lower_process_priority()
    args = build_parser().parse_args(argv)
    account = str(args.account or "").strip()
    key = os.environ.get("QQ_VIEW_KEY") or args.key or ""
    if not key:
        print(json.dumps({"ok": False, "error": "缺少数据库密钥"}, ensure_ascii=False))
        return 2

    outdir = Path(args.outdir).expanduser()
    work_dir = outdir / "work"
    plaintext_db = outdir / "nt_msg_plaintext.db"
    script_dir = Path(__file__).resolve().parent
    # 单会话同步的 outdir 是临时目录，缓存必须落在持久目录，否则每次都要重建。
    debug_dir = Path(args.debug_out).expanduser() if args.debug_out else outdir
    output_path = outdir / OUTPUT_NAME
    state_path = debug_dir / SYNC_STATE_NAME

    if args.verify_key:
        # 只做候选密钥验证：不复制整库、不导出明文、不写 qq_view.json。
        try:
            db_dir = resolve_db_dir(args.db_dir, account)
            sqlcipher = resolve_sqlcipher(args.sqlcipher, script_dir)
            verify_database_key(sqlcipher, db_dir, key, work_dir)
            print(json.dumps({"ok": True, "verified": True}, ensure_ascii=False))
            return 0
        except SyncError as exc:
            print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
            return 1
        except Exception as exc:  # noqa: BLE001 - 交给插件后台统一展示
            print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}, ensure_ascii=False))
            return 1
        finally:
            shutil.rmtree(work_dir, ignore_errors=True)

    try:
        db_dir = resolve_db_dir(args.db_dir, account)
        sqlcipher = resolve_sqlcipher(args.sqlcipher, script_dir)
        source_db, copied, main_stripped = copy_db_bundle(db_dir, work_dir, strip_main=True)
        if main_stripped:
            # [性能]: 复制时已经跳过 QQ 头，不再整份重写一遍。
            stripped_db = source_db
        else:
            stripped_db = work_dir / "nt_msg.sqlcipher.db"
            strip_qq_header(source_db, stripped_db)
        # [性能]: 上次成功后只解析新增与近期消息，历史消息直接复用旧结果；
        # 换目录、换账号、单会话同步或结果文件缺失时自动退回全量。
        previous_state = load_sync_state(state_path)
        base_view: dict[str, Any] | None = None
        if (
            not args.conversation
            and not args.full
            and previous_state.get("dbDir") == str(db_dir)
            and previous_state.get("account") == account
            and output_path.is_file()
        ):
            try:
                candidate = json.loads(output_path.read_text("utf-8"))
            except (OSError, ValueError):
                candidate = None
            if isinstance(candidate, dict) and isinstance(candidate.get("messages"), dict):
                base_view = candidate
        view, last_ts = build_view_from_encrypted(
            sqlcipher,
            stripped_db,
            key,
            account,
            args.sample,
            args.max_messages,
            db_dir,
            args.conversation,
            include_extras=args.extras,
            media_cache_dir=debug_dir,
            base_view=base_view,
        )
        view["dbDir"] = str(db_dir)
        view["dbMtime"] = int((db_dir / DB_BASENAME).stat().st_mtime)
        write_json_atomic(output_path, view)
        # [性能]: 全量（含 --full）之后也记录时间水位，方便诊断上次同步到的位置。
        if last_ts and not args.conversation:
            write_sync_state(
                state_path,
                {
                    "version": 2,
                    "dbDir": str(db_dir),
                    "account": account,
                    "lastTs": last_ts,
                    "lastSync": iso_now(),
                },
            )
        # [临时诊断]: 未识别消息的原始载荷片段，只写到插件私有目录；默认关闭。
        if DEBUG_ENABLED:
            try:
                debug_dir.mkdir(parents=True, exist_ok=True)
                write_json_atomic(debug_dir / "debug_unparsed.json", {"items": DEBUG_UNPARSED})
            except OSError:
                pass
        print(
            json.dumps(
                {
                    "ok": True,
                    "out": str(output_path),
                    "dbDir": str(db_dir),
                    "copied": [path.name for path in copied],
                    "incremental": bool(base_view),
                    "stats": view["stats"],
                },
                ensure_ascii=False,
            )
        )
        return 0
    except SyncError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        return 1
    except Exception as exc:  # noqa: BLE001 - 交给插件后台统一展示
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}, ensure_ascii=False))
        return 1
    finally:
        # [修复]: 复制、解密、查询或写文件失败时也要回收整库副本；--keep-work 保留排查现场。
        # 清理自身不得抛错，否则会覆盖上面的 return 或掩盖原始异常。
        if not args.keep_work:
            try:
                shutil.rmtree(work_dir, ignore_errors=True)
            except Exception:  # noqa: BLE001 - 清理失败不影响同步结果
                pass


if __name__ == "__main__":
    raise SystemExit(main())
