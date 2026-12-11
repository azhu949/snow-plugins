# 第三方组件与许可

本插件复用以下开源项目的脚本与二进制组件。它们按原许可证分发，本插件不修改其许可证文本。

## qqnt-db-export

- 仓库：https://github.com/ShintoKosei/qqnt-db-export
- 作者：ShintoKosei
- 许可证：MIT（全文见 `sidecar/qqnt-db-export-LICENSE.txt`）
- 复用文件：
  - `sidecar/qqnt_windows_export.py`：定位 `wrapper.node` 中的密钥函数、以 Windows 调试器附加 QQ、读取 16 字节数据库密钥、复制数据库并去掉前 1024 字节头。
  - `sidecar/qqnt_extract_self_messages.py`：Protobuf 文本提取的参考实现；本插件的 `sidecar/sync.py` 移植了其递归解析思路，但改为读取所有会话与全部消息，不再只筛选本人发送的消息。
- 说明：上游 README 明确提示该工具仅用于自己的账号与设备，并警告调试附加 QQ 可能被安全组件拦截、可能影响聊天记录。本插件同样只在本机只读使用。

## qq-cli（macOS 方案参考）

- 仓库：https://github.com/dxfxbfg/qq-cli
- 作者：dxfxbfg
- 许可证：MIT
- 复用思路与代码：
  - `sidecar/qqnt_macos_export.py`：Mach-O（fat/arm64）静态定位 `nt_sqlite3_key_v2` 的 ADRP+ADD 指令对、lldb 以调试方式启动 QQ、从 x2/x3 寄存器抓取密钥、跳过 `login.db` 固定 key 的实现，参考并移植自该项目的 `find_key_func.py`、`precise_locate.py` 与 `getkey_helper.py`。
- 说明：该实现只支持 macOS（Apple Silicon）。上游同样要求“只处理使用者本人设备上、本人账号的数据”，并提示提取密钥需要临时调整 macOS SIP 的调试保护。

## SQLCipher CLI（Windows x64 构建）

- 构建来源：https://github.com/ShintoKosei/sqlcipher-windows-builds
- 许可证：BSD-style，见 `sidecar/sqlcipher/SQLCIPHER_LICENSE.txt` 与 `sidecar/sqlcipher/SQLCIPHER_SQLITE_LICENSE.md`
- 构建信息：`sidecar/sqlcipher/BUILD_INFO.txt`
- 复用文件：`sqlcipher.exe`、`libcrypto-3-x64.dll`、`zlib1.dll`
- 用途：仅用于把本地 `nt_msg.db` 副本导出为明文 SQLite，供只读查询。

## 许可证文本位置

- `sidecar/qqnt-db-export-LICENSE.txt`
- `sidecar/sqlcipher/SQLCIPHER_LICENSE.txt`
- `sidecar/sqlcipher/SQLCIPHER_SQLITE_LICENSE.md`
