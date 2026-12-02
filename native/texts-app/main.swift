// The Texts window: the dashboard's /texts page (the SMS line as a messaging
// app) in a window of its own, so it is something to open from the Dock or
// Spotlight rather than a tab to find.
//
// It holds no logic of its own. Everything shown and everything sent goes
// through the dashboard server, which this app needs running: when it is
// not, the window says so and tries again by itself.
import Cocoa
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
  private var window: NSWindow!
  private var web: WKWebView!
  private var retry: Timer?
  private let home: URL = {
    let fromPlist = Bundle.main.object(forInfoDictionaryKey: "HarnessTextsURL") as? String
    return URL(string: fromPlist ?? "") ?? URL(string: "http://127.0.0.1:4747/texts")!
  }()

  func applicationDidFinishLaunching(_ note: Notification) {
    let name =
      Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String ?? "Texts"

    web = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
    web.navigationDelegate = self
    web.uiDelegate = self
    web.allowsBackForwardNavigationGestures = false

    window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1080, height: 720),
      styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered,
      defer: false)
    window.title = name
    window.minSize = NSSize(width: 380, height: 420)
    window.contentView = web
    window.center()
    // The last size and place win over the default, from the second launch on.
    window.setFrameAutosaveName("TextsWindow")
    window.isReleasedWhenClosed = false

    NSApp.mainMenu = buildMenu(appName: name)
    load()
    // Opened by the harness at its start, the window must not take the
    // screen from whatever the person is doing; opened by hand, it comes
    // forward as any app does.
    window.makeKeyAndOrderFront(nil)
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
    if !hasVisibleWindows { window.makeKeyAndOrderFront(nil) }
    return true
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

  @objc func load() {
    retry?.invalidate()
    retry = nil
    web.load(URLRequest(url: home))
  }

  // ── Navigation ────────────────────────────────────────────────────────
  // The window is for the dashboard and nothing else. A link in a message
  // goes to the browser, where an address bar says where it led.
  private func isOurs(_ url: URL?) -> Bool {
    guard let url = url else { return false }
    if url.scheme == "about" || url.scheme == "blob" || url.scheme == "data" { return true }
    return url.host == home.host && url.port == home.port
  }

  func webView(
    _ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    if isOurs(action.request.url) {
      decisionHandler(.allow)
    } else {
      if let url = action.request.url { NSWorkspace.shared.open(url) }
      decisionHandler(.cancel)
    }
  }

  // target="_blank": an attachment of ours opens in the browser too, since
  // this window has no way back from a bare picture.
  func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
    for action: WKNavigationAction, windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if let url = action.request.url { NSWorkspace.shared.open(url) }
    return nil
  }

  func webView(
    _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
    withError error: Error
  ) {
    showDown()
  }

  private func showDown() {
    let html = """
      <!doctype html><meta charset="utf-8">
      <style>
        html { color-scheme: light dark; }
        body { font: 14px -apple-system, sans-serif; display: grid; place-items: center;
               height: 100vh; margin: 0; color: #86868b; text-align: center; }
        b { display: block; color: CanvasText; font-size: 16px; margin-bottom: 6px; }
      </style>
      <div><b>The harness dashboard is not running</b>
      This window shows \(home.absoluteString).<br>It will connect by itself when the dashboard is back.</div>
      """
    web.loadHTMLString(html, baseURL: nil)
    retry?.invalidate()
    retry = Timer.scheduledTimer(withTimeInterval: 4, repeats: false) { [weak self] _ in
      self?.load()
    }
  }

  // ── Menu ──────────────────────────────────────────────────────────────
  // A web view takes its copy, paste and undo from the Edit menu: without
  // one, Cmd-V in the message field does nothing.
  private func buildMenu(appName: String) -> NSMenu {
    let main = NSMenu()

    let app = NSMenu()
    app.addItem(
      withTitle: "Hide \(appName)", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    app.addItem(.separator())
    app.addItem(
      withTitle: "Quit \(appName)", action: #selector(NSApplication.terminate(_:)),
      keyEquivalent: "q")
    main.addItem(submenu(app, title: appName))

    let edit = NSMenu(title: "Edit")
    edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
    edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
    edit.addItem(.separator())
    edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    edit.addItem(
      withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    main.addItem(submenu(edit, title: "Edit"))

    let view = NSMenu(title: "View")
    let reload = view.addItem(withTitle: "Reload", action: #selector(load), keyEquivalent: "r")
    reload.target = self
    main.addItem(submenu(view, title: "View"))

    let win = NSMenu(title: "Window")
    win.addItem(
      withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    win.addItem(
      withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    main.addItem(submenu(win, title: "Window"))
    NSApp.windowsMenu = win
    return main
  }

  private func submenu(_ menu: NSMenu, title: String) -> NSMenuItem {
    let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
    item.submenu = menu
    return item
  }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
