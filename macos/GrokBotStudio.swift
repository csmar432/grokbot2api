import Cocoa
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKUIDelegate {
    var window: NSWindow!
    var webView: WKWebView!
    var statusItem: NSStatusItem!
    var serverProcess: Process?
    var pollTimer: Timer?
    var serverLoaded = false

    let port: Int = Int(ProcessInfo.processInfo.environment["GROKBOT_PORT"] ?? "3010") ?? 3010
    var baseURL: URL { URL(string: "http://127.0.0.1:\(port)/")! }
    var dataDir: String {
        let dir = NSHomeDirectory() + "/Library/Application Support/GrokBot Studio"
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        return dir
    }
    var appResourcesRoot: String {
        if let res = Bundle.main.resourcePath {
            let bundled = res + "/app"
            if FileManager.default.fileExists(atPath: bundled + "/src/server.mjs") {
                return bundled
            }
        }
        if let p = Bundle.main.object(forInfoDictionaryKey: "GrokBotProjectRoot") as? String, !p.isEmpty,
           FileManager.default.fileExists(atPath: p + "/src/server.mjs") {
            return p
        }
        return NSHomeDirectory() + "/Desktop/grokbot2api"
    }
    private lazy var localSession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.connectionProxyDictionary = [:] // bypass Clash/system proxy for 127.0.0.1
        cfg.timeoutIntervalForRequest = 1.0
        return URLSession(configuration: cfg)
    }()

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMainMenu()
        setupStatusBar()
        setupWindow()
        ensureServerAndLoad()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showWindow()
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        pollTimer?.invalidate()
        stopOwnedServer()
    }

    // MARK: - Window & WebView
    private func setupWindow() {
        let frame = NSRect(x: 0, y: 0, width: 1220, height: 800)
        window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "GrokBot Studio"
        window.minSize = NSSize(width: 920, height: 620)
        window.center()
        window.delegate = self
        window.isReleasedWhenClosed = false

        let cfg = WKWebViewConfiguration()
        cfg.preferences.setValue(true, forKey: "developerExtrasEnabled")
        webView = WKWebView(frame: frame, configuration: cfg)
        webView.uiDelegate = self
        webView.autoresizingMask = [.width, .height]
        window.contentView = webView

        showSplash(message: "正在连接 GrokBot Studio 本地网关…")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil) // Hide to menu bar instead of terminating
        return false
    }

    private func showSplash(message: String) {
        let html = """
        <!doctype html><html><head><meta charset="utf-8"><style>
        body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0D2318;color:#E8F3EC;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
        .box{text-align:center}.dot{width:14px;height:14px;border-radius:50%;background:#4ADE80;box-shadow:0 0 18px #4ADE80;margin:0 auto 16px;animation:p 1.2s infinite ease-in-out}
        @keyframes p{0%,100%{transform:scale(.85);opacity:.6}50%{transform:scale(1.15);opacity:1}}
        h2{margin:0 0 8px;font-size:18px;font-weight:600}p{margin:0;color:#8AB099;font-size:13px}
        </style></head><body><div class="box"><div class="dot"></div><h2>GrokBot Studio</h2><p>\(message)</p></div></body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    // MARK: - Native Menu & Tray
    private func setupMainMenu() {
        let mainMenu = NSMenu()
        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "关于 GrokBot Studio", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏窗口", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "退出 GrokBot Studio", action: #selector(quitApp), keyEquivalent: "q")
        appMenuItem.submenu = appMenu

        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu

        let viewMenuItem = NSMenuItem()
        mainMenu.addItem(viewMenuItem)
        let viewMenu = NSMenu(title: "视图")
        viewMenu.addItem(withTitle: "刷新页面", action: #selector(reloadPage), keyEquivalent: "r")
        viewMenu.addItem(withTitle: "重启后端网关", action: #selector(restartServer), keyEquivalent: "")
        viewMenuItem.submenu = viewMenu

        NSApp.mainMenu = mainMenu
    }

    private func setupStatusBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let btn = statusItem.button {
            if let img = NSImage(systemSymbolName: "cpu.fill", accessibilityDescription: "GrokBot Studio") {
                img.isTemplate = true
                btn.image = img
                btn.imagePosition = .imageLeading
            }
            btn.title = " GrokBot"
        }
        let menu = NSMenu()
        menu.addItem(withTitle: "显示主窗口", action: #selector(showWindow), keyEquivalent: "")
        menu.addItem(withTitle: "刷新界面", action: #selector(reloadPage), keyEquivalent: "")
        menu.addItem(withTitle: "重启后端网关", action: #selector(restartServer), keyEquivalent: "")
        menu.addItem(withTitle: "在浏览器打开", action: #selector(openInBrowser), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "退出 GrokBot Studio", action: #selector(quitApp), keyEquivalent: "")
        statusItem.menu = menu
    }

    @objc private func showWindow() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func reloadPage() {
        if serverLoaded { webView.reload() } else { ensureServerAndLoad() }
    }

    @objc private func openInBrowser() {
        NSWorkspace.shared.open(baseURL)
    }

    @objc private func restartServer() {
        serverLoaded = false
        showSplash(message: "正在重启后端网关…")
        stopOwnedServer()
        let kill = Process()
        kill.executableURL = URL(fileURLWithPath: "/usr/bin/pkill")
        kill.arguments = ["-f", "(grokbot2api|GrokBot Studio\\.app).*/src/server\\.mjs"]
        try? kill.run()
        kill.waitUntilExit()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
            self.startServerProcess()
            self.startPolling()
        }
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }

    // MARK: - Server Lifecycle
    private func ensureServerAndLoad() {
        checkServerReady { ready in
            if ready {
                self.loadMainUI()
            } else {
                self.startServerProcess()
                self.startPolling()
            }
        }
    }

    private func findNodeBinary() -> String? {
        var candidates: [String] = []
        if let res = Bundle.main.resourcePath {
            candidates.append(res + "/node")
        }
        candidates.append(contentsOf: [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            NSHomeDirectory() + "/.local/bin/node",
            "/usr/bin/node"
        ])
        for c in candidates where FileManager.default.isExecutableFile(atPath: c) {
            return c
        }
        return nil
    }

    private func startServerProcess() {
        guard let node = findNodeBinary() else {
            showSplash(message: "未找到 Node.js，请先安装 Node.js 22.13+")
            return
        }
        let root = appResourcesRoot
        let script = root + "/src/server.mjs"
        guard FileManager.default.fileExists(atPath: script) else {
            showSplash(message: "未找到服务端脚本：\(script)")
            return
        }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: node)
        proc.arguments = [script, String(port)]
        proc.currentDirectoryURL = URL(fileURLWithPath: root)
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = NSHomeDirectory() + "/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
        if env["GROKBOT_DATA_DIR"] == nil || env["GROKBOT_DATA_DIR"]!.isEmpty {
            env["GROKBOT_DATA_DIR"] = dataDir
        }
        proc.environment = env
        let logURL = URL(fileURLWithPath: dataDir + "/grokbot2api.log")
        if !FileManager.default.fileExists(atPath: logURL.path) {
            FileManager.default.createFile(atPath: logURL.path, contents: nil)
        }
        if let fh = try? FileHandle(forWritingTo: logURL) {
            fh.seekToEndOfFile()
            proc.standardOutput = fh
            proc.standardError = fh
        }
        proc.standardInput = FileHandle.nullDevice
        do {
            try proc.run()
            serverProcess = proc
        } catch {
            showSplash(message: "启动后端失败：\(error.localizedDescription)")
        }
    }

    private func stopOwnedServer() {
        if let p = serverProcess, p.isRunning {
            p.terminate()
            let deadline = Date().addingTimeInterval(2.0)
            while p.isRunning && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.05)
            }
            if p.isRunning { kill(p.processIdentifier, SIGKILL) }
        }
        serverProcess = nil
    }

    private func checkServerReady(completion: @escaping (Bool) -> Void) {
        var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/healthz")!)
        req.timeoutInterval = 1.0
        localSession.dataTask(with: req) { _, resp, _ in
            let ok = (resp as? HTTPURLResponse)?.statusCode == 200
            DispatchQueue.main.async { completion(ok) }
        }.resume()
    }

    private func startPolling() {
        pollTimer?.invalidate()
        var ticks = 0
        pollTimer = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { t in
            ticks += 1
            self.checkServerReady { ready in
                if ready {
                    t.invalidate()
                    self.loadMainUI()
                } else if ticks > 75 {
                    t.invalidate()
                    self.showSplash(message: "网关启动超时，请检查 ~/Library/Application Support/GrokBot Studio/grokbot2api.log")
                }
            }
        }
    }

    private func loadMainUI() {
        serverLoaded = true
        webView.load(URLRequest(url: baseURL))
    }

    // MARK: - WKUIDelegate (alert / confirm)
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = "GrokBot Studio"
        alert.informativeText = message
        alert.addButton(withTitle: "好")
        alert.runModal()
        completionHandler()
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = "确认操作"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { resp in
            completionHandler(resp == .OK ? panel.urls : nil)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
