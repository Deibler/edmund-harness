// Reads one web page with WebKit, the engine Safari uses, and prints it as
// one line of JSON: {"title","text","html","url","seconds"} or {"error"}.
//
// It is a real browser engine on this Mac, so a site that turns away a
// plain request or a headless browser usually answers it. Nothing appears
// on screen, nothing is clicked, and no challenge is solved: a page that
// still shows a wall when the time is up is handed back as it is, and the
// caller sees the wall for what it is.
//
// What a page may not do here:
//  - use Safari's cookies or leave any behind: the data store is in memory
//    only, so no site sees a login and nothing is kept;
//  - reach this machine or the local network: a navigation, redirect or
//    sub-request to a private address is refused;
//  - play sound, open a window, or download a file.
//
// It asks as the plain engine first and under Safari's name second, and only
// when the first try met a wall (see `underSafariName`).
//
// usage: page-reader <url | -> [max seconds]   ("-": the address is read from standard input)

import AppKit
import WebKit

func say(_ fields: [String: Any], code: Int32) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: fields)) ?? Data("{\"error\":\"could not encode\"}".utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
    exit(code)
}

let arguments = CommandLine.arguments
// "-" for the address means it is the first line of standard input. The
// harness passes it that way: a command line can be read by any process on
// the machine and is written to the process log, and an address can carry
// a key.
let givenAddress = arguments.count > 1 ? arguments[1] : ""
let address = givenAddress == "-" ? (readLine(strippingNewline: true) ?? "") : givenAddress
guard let startURL = URL(string: address.trimmingCharacters(in: .whitespacesAndNewlines)),
    let startScheme = startURL.scheme?.lowercased(), startScheme == "http" || startScheme == "https"
else {
    say(["error": "usage: page-reader <http(s) url | -> [max seconds]"], code: 2)
}
let maxSeconds = arguments.count > 2 ? min(max(Double(arguments[2]) ?? 24, 3), 60) : 24

// ── Private addresses ────────────────────────────────────────────────────

func isPrivateIPv4(_ parts: [Int]) -> Bool {
    let a = parts[0], b = parts[1]
    return a == 0 || a == 10 || a == 127 || (a == 169 && b == 254) || (a == 172 && (16...31).contains(b))
        || (a == 192 && b == 168) || (a == 100 && (64...127).contains(b)) || (a == 198 && (b == 18 || b == 19))
        || a >= 224
}

func isPrivateAddress(_ address: String) -> Bool {
    let lower = address.lowercased()
    let v4 = lower.split(separator: ".").compactMap { Int($0) }
    if v4.count == 4, lower.split(separator: ".").count == 4 { return isPrivateIPv4(v4) }
    if lower.contains(":") {
        if lower == "::1" || lower == "::" { return true }
        if lower.hasPrefix("fc") || lower.hasPrefix("fd") { return true }
        if lower.hasPrefix("fe8") || lower.hasPrefix("fe9") || lower.hasPrefix("fea") || lower.hasPrefix("feb") { return true }
        // An IPv4 address carried inside an IPv6 one.
        if let mapped = lower.range(of: "::ffff:") {
            return isPrivateAddress(String(lower[mapped.upperBound...]))
        }
    }
    return false
}

/// Whether a host is this machine or on a private network: by its name, as
/// a literal address, or by what its name resolves to.
func isPrivateHost(_ rawHost: String) -> Bool {
    var host = rawHost.lowercased()
    if host.hasPrefix("[") && host.hasSuffix("]") { host = String(host.dropFirst().dropLast()) }
    if host.hasSuffix(".") { host = String(host.dropLast()) }
    if host.isEmpty { return true }
    if host == "localhost" || host.hasSuffix(".localhost") || host.hasSuffix(".local") || host.hasSuffix(".internal") {
        return true
    }
    if isPrivateAddress(host) { return true }

    var hints = addrinfo()
    hints.ai_socktype = SOCK_STREAM
    var found: UnsafeMutablePointer<addrinfo>?
    guard getaddrinfo(host, nil, &hints, &found) == 0, let first = found else { return false }
    defer { freeaddrinfo(first) }
    var next: UnsafeMutablePointer<addrinfo>? = first
    while let entry = next {
        var name = [CChar](repeating: 0, count: Int(NI_MAXHOST))
        if getnameinfo(entry.pointee.ai_addr, entry.pointee.ai_addrlen, &name, socklen_t(name.count), nil, 0, NI_NUMERICHOST) == 0 {
            let address = String(cString: name).split(separator: "%").first.map(String.init) ?? ""
            if isPrivateAddress(address) { return true }
        }
        next = entry.pointee.ai_next
    }
    return false
}

/// Rules WebKit applies to every load a page starts, sub-requests included,
/// which the navigation delegate never sees. The filter syntax has no
/// alternation, so there is one rule for each prefix.
func privateNetworkRules() -> String {
    let octet = "[0-9]+"
    var hosts = ["localhost[:/]", "\\["]
    for first in ["0", "10", "127"] { hosts.append("\(first)\\.\(octet)\\.\(octet)\\.\(octet)[:/]") }
    var pairs = ["192\\.168", "169\\.254", "198\\.18", "198\\.19"]
    for second in 16...31 { pairs.append("172\\.\(second)") }
    for second in 64...127 { pairs.append("100\\.\(second)") }
    for pair in pairs { hosts.append("\(pair)\\.\(octet)\\.\(octet)[:/]") }
    var rules: [[String: Any]] = []
    for scheme in ["https?", "wss?"] {
        for host in hosts {
            rules.append(["trigger": ["url-filter": "^\(scheme)://\(host)"], "action": ["type": "block"]])
        }
        for suffix in ["local", "localhost", "internal"] {
            rules.append(["trigger": ["url-filter": "^\(scheme)://[^/:]*\\.\(suffix)[:/]"], "action": ["type": "block"]])
        }
    }
    rules.append(["trigger": ["url-filter": "^file:"], "action": ["type": "block"]])
    rules.append(["trigger": ["url-filter": "^ftp:"], "action": ["type": "block"]])
    let data = try! JSONSerialization.data(withJSONObject: rules)
    return String(data: data, encoding: .utf8)!
}

// ── The reader ───────────────────────────────────────────────────────────

/// What a wall says while it is deciding. A check that is going to pass
/// replaces the page with the real one within a few seconds.
let challengeWords = ["just a moment", "checking your browser", "verify you are human", "verifying you are human", "prove your humanity"]
/// What a wall says once it has refused.
let refusalWords = [
    "access denied", "has been denied", "are you a robot", "captcha", "security check", "unusual traffic",
    "pardon our interruption", "error page", "attention required", "press & hold", "press and hold",
]

/// Safari's version, for the name Safari gives this engine.
let safariVersion = Bundle(path: "/Applications/Safari.app")?.infoDictionary?["CFBundleShortVersionString"] as? String

final class Reader: NSObject, WKNavigationDelegate {
    let address: URL
    let rules: WKContentRuleList
    let started = Date()
    var view: WKWebView!
    var attemptStarted = Date()
    /// The engine is asked plainly first, and under Safari's name only if
    /// that meets a wall. Measured 2026-12-05 on eight walled pages, read
    /// back to back each way: sites behind one common check passed without
    /// the name and stalled with it (4 of 5), and two big shops answered
    /// only with it. Neither name opens everything.
    var underSafariName = false
    var engineToken = "605.1.15"
    var loaded = false
    var lastLength = -1
    var unchangedTicks = 0
    var refused: String?

    init(address: URL, rules: WKContentRuleList) {
        self.address = address
        self.rules = rules
        super.init()
        begin()
    }

    /// A fresh view each time: its data store is in memory only, so the
    /// second try carries nothing the first was handed.
    func begin() {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.mediaTypesRequiringUserActionForPlayback = .all
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.userContentController.add(rules)
        if underSafariName, let safariVersion {
            configuration.applicationNameForUserAgent = "Version/\(safariVersion) Safari/\(engineToken)"
        }
        view?.navigationDelegate = nil
        view?.stopLoading()
        view = WKWebView(frame: NSRect(x: 0, y: 0, width: 1440, height: 900), configuration: configuration)
        view.navigationDelegate = self
        attemptStarted = Date()
        loaded = false
        lastLength = -1
        unchangedTicks = 0
        view.load(URLRequest(url: address))
    }

    var elapsed: Double { Date().timeIntervalSince(started) }
    var attemptElapsed: Double { Date().timeIntervalSince(attemptStarted) }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, let scheme = url.scheme?.lowercased() else { return decisionHandler(.cancel) }
        // Frames built from a string by the page itself.
        if scheme == "about" || scheme == "blob" || scheme == "data" {
            return decisionHandler(action.targetFrame?.isMainFrame == false ? .allow : .cancel)
        }
        guard scheme == "http" || scheme == "https", let host = url.host, !isPrivateHost(host) else {
            if action.targetFrame?.isMainFrame != false { refused = "the page led to a private address (\(url.host ?? scheme))" }
            return decisionHandler(.cancel)
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        // A PDF is shown in a viewer with no text to hand back: say so at once, and the caller's
        // other readers take it from there.
        if response.isForMainFrame, response.response.mimeType?.lowercased() == "application/pdf" {
            refused = "a PDF, which this reader does not read"
        }
        // Anything WebKit would save as a file and not show is not a page.
        decisionHandler(response.canShowMIMEType && refused == nil ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { if webView === view { loaded = true } }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { if webView === view { loaded = true } }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard webView === view else { return }
        // A redirect the page followed, or a frame load that was cancelled, also ends up here: only
        // a main load that never produced a page is a failure.
        if let refused { say(["error": refused], code: 1) }
        if (error as NSError).code == NSURLErrorCancelled { return }
        if view.url == nil || lastLength <= 0 { say(["error": error.localizedDescription], code: 1) }
    }

    /// Every half second: hand the page back once it has loaded and its
    /// text has stopped changing, or when the time is up.
    func tick() {
        if let refused { say(["error": refused], code: 1) }
        let asked = view
        let script = "[document.title, document.body ? document.body.innerText : '', document.documentElement ? document.documentElement.outerHTML : '', navigator.userAgent]"
        view.evaluateJavaScript(script) { value, _ in
            // An answer from the view the first try used, arriving after the second began.
            guard asked === self.view else { return }
            let parts = value as? [String] ?? ["", "", "", ""]
            let title = parts[0], text = parts[1], html = parts[2]
            if let token = parts[3].range(of: #"AppleWebKit/([0-9.]+)"#, options: .regularExpression) {
                self.engineToken = String(parts[3][token].dropFirst("AppleWebKit/".count))
            }
            // A clock or a ticker changes a few characters all the time: that is not the page still loading.
            let drift = abs(text.count - self.lastLength)
            self.unchangedTicks = drift <= max(20, text.count / 200) ? self.unchangedTicks + 1 : 0
            self.lastLength = text.count

            let sample = (title + " " + text.prefix(1500)).lowercased()
            let short = text.count < 2000
            let challenge = short && challengeWords.contains { sample.contains($0) }
            let refusal = short && !challenge && refusalWords.contains { sample.contains($0) }
            // Some pages never report that they finished loading, because an advert or a tracker
            // is still coming (two news articles held the whole clock that way). Text that has
            // not moved for three seconds is a page that is there.
            let still = self.unchangedTicks >= 3 && (self.loaded || (self.unchangedTicks >= 6 && self.attemptElapsed > 6))
            let outOfTime = self.elapsed > maxSeconds

            if challenge || refusal {
                // How long this wall is given to turn into the page. A check in
                // progress gets longer than a flat refusal on the first try; on
                // the second a refusal gets longest, because one shop took 14 s
                // to swap its error page for the real one.
                let patience: Double = self.underSafariName ? (challenge ? 8 : 12) : (challenge ? 8 : 3.5)
                guard (still && self.attemptElapsed > patience) || outOfTime else { return }
                if !self.underSafariName, safariVersion != nil, maxSeconds - self.elapsed > 6 {
                    self.underSafariName = true
                    self.begin()
                    return
                }
            } else {
                // A page with nothing on it gets a few seconds to fill in, not the whole clock.
                let blankForLong = still && text.isEmpty && self.attemptElapsed > 8
                guard (still && self.attemptElapsed > 2.5 && !text.isEmpty) || blankForLong || outOfTime else { return }
            }

            if let host = self.view.url?.host, isPrivateHost(host) {
                say(["error": "the page led to a private address (\(host))"], code: 1)
            }
            say(
                [
                    "title": title,
                    "text": String(text.prefix(1_000_000)),
                    "html": String(html.prefix(3_000_000)),
                    "url": self.view.url?.absoluteString ?? "",
                    "seconds": (self.elapsed * 10).rounded() / 10,
                    "as": self.underSafariName ? "safari" : "webkit",
                ], code: 0)
        }
    }
}

if let host = startURL.host, isPrivateHost(host) {
    say(["error": "a private address (\(host))"], code: 1)
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

var reader: Reader?
WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "edmund-private-network", encodedContentRuleList: privateNetworkRules()) { list, error in
    guard let list else {
        // Without the rules a page could ask this machine's own services for things: do not read at all.
        say(["error": "could not set the private-network rules: \(error?.localizedDescription ?? "unknown")"], code: 1)
    }
    let made = Reader(address: startURL, rules: list)
    reader = made
    Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in made.tick() }
}

// Whatever happens, do not outlive the caller's patience.
DispatchQueue.main.asyncAfter(deadline: .now() + maxSeconds + 6) {
    say(["error": "no page in \(Int(maxSeconds + 6)) s"], code: 1)
}
RunLoop.main.run()
