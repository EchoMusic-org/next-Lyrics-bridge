// 灵动岛歌词桥接插件设置页
// 宿主通过 Loader 注入 plugin: EchoPluginContext（见 PluginSettingsDialog.qml）。
// 页面不直接操作 WS 连接：读写走 plugin.executeCommand 桥接命令，
// 配置持久化与重连逻辑都在插件 JS 侧完成。
pragma ComponentBehavior: Bound
import QtQuick
import EchoMusic.Controls
import EchoMusic.PluginSdk
import EchoMusic.Settings
import EchoMusic.Theme

SettingsSection {
    id: root

    required property EchoPluginContext plugin

    property string serverUrl: ""
    property bool autoReconnect: true
    property bool autoLaunch: true

    heading: qsTr("灵动岛歌词")
    glyph: "music-note"

    // 拉取当前配置
    Component.onCompleted: {
        if (!plugin) return
        const op = plugin.executeCommand("bridge-get-settings")
        if (!op) return
        op.completed.connect(function () {
            if (op.state !== 2) return
            const result = op.result
            if (result && typeof result === "object") {
                root.serverUrl = result.serverUrl || ""
                root.autoReconnect = result.autoReconnect !== false
                root.autoLaunch = result.autoLaunch !== false
            }
        })
    }

    function saveSettings() {
        if (!plugin) return
        plugin.executeCommand("bridge-save-settings", {
            serverUrl: root.serverUrl,
            autoReconnect: root.autoReconnect,
            autoLaunch: root.autoLaunch,
        })
    }

    function openIslandSettings() {
        if (!plugin) return
        plugin.executeCommand("bridge-open-island-settings")
    }

    SettingsRow {
        heading: qsTr("服务端地址")
        description: qsTr("EchoMusic-Lyrics-WinIsland WebSocket 服务地址")
        EchoTextField {
            implicitWidth: 260
            text: root.serverUrl
            placeholderText: "ws://127.0.0.1:17195"
            enabled: true
            onTextEdited: root.serverUrl = text
            onAccepted: root.saveSettings()
        }
    }

    SettingsDivider {}

    SettingsRow {
        heading: qsTr("自动重连")
        description: qsTr("断开后自动重新连接")
        EchoSwitch {
            colors: Theme.floating
            checked: root.autoReconnect
            Accessible.name: qsTr("自动重连")
            onToggled: root.autoReconnect = checked
        }
    }

    SettingsDivider {}

    SettingsRow {
        heading: qsTr("自动启动辅助进程")
        description: qsTr("播放器启动时自动运行 WinIsland 服务端（仅 Windows 生效）")
        EchoSwitch {
            colors: Theme.floating
            checked: root.autoLaunch
            Accessible.name: qsTr("自动启动辅助进程")
            onToggled: root.autoLaunch = checked
        }
    }

    SettingsDivider {}

    SettingsRow {
        heading: qsTr("操作")
        description: qsTr("保存后立即重连服务端")
        Row {
            spacing: 12
            EchoSoftButton {
                colors: Theme.floating
                size: EchoControlSize.Compact
                text: qsTr("打开设置")
                onClicked: root.openIslandSettings()
            }
            EchoSoftButton {
                colors: Theme.floating
                size: EchoControlSize.Compact
                text: qsTr("保存并重连")
                onClicked: root.saveSettings()
            }
        }
    }
}
