import Cocoa

struct WindowQuota: Decodable {
    let used: Int?
    let remaining: Int?
    let resetsIn: String?
}

struct CodexQuota: Decodable {
    let available: Bool?
    let plan: String?
    let primary: WindowQuota?
    let secondary: WindowQuota?
}

struct AgyPool: Decodable {
    let label: String?
    let remaining: Int?
    let resetsIn: String?
}

struct AgyQuota: Decodable {
    let available: Bool?
    let pools: [AgyPool]?
}

struct LocalQuota: Decodable {
    let available: Bool?
    let model: String?
}

struct QuotaSnapshot: Decodable {
    let codex: CodexQuota?
    let antigravity: AgyQuota?
    let local: LocalQuota?
}

struct BackendHealth: Decodable {
    let state: String?
    let downForSec: Int?
    let successes: Int?
    let failures: Int?
}

struct RouterConfig: Decodable {
    let enabled: Bool?
    let writeMode: Bool?
    let dlpMode: String?
}

struct LedgerSummary: Decodable {
    let totalCalls: Int?
    let crossReviews: Int?
    let dlpRedactions: Int?
}

struct StatusResponse: Decodable {
    let config: RouterConfig?
    let quota: QuotaSnapshot?
    let health: [String: BackendHealth]?
    let ledger: LedgerSummary?
}

class AnvilMenuBarDelegate: NSObject, NSApplicationDelegate {
    var statusItem: NSStatusItem!
    var timer: Timer?
    var cliPath: String = ""
    var nodePath: String = "/opt/homebrew/bin/node"
    var latest: StatusResponse?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let args = CommandLine.arguments
        if let idx = args.firstIndex(of: "--cli"), idx + 1 < args.count {
            cliPath = args[idx + 1]
        }
        if let idx = args.firstIndex(of: "--node"), idx + 1 < args.count {
            nodePath = args[idx + 1]
        }

        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        updateButton(pct: nil, enabled: true, writeMode: false)
        rebuildMenu()
        refresh()

        timer = Timer.scheduledTimer(withTimeInterval: 30.0, repeats: true) { [weak self] _ in
            self?.refresh()
        }
    }

    func runCli(_ cliArgs: [String], completion: ((String?) -> Void)? = nil) {
        DispatchQueue.global(qos: .utility).async {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: self.nodePath)
            proc.arguments = [self.cliPath] + cliArgs
            let pipe = Pipe()
            proc.standardOutput = pipe
            proc.standardError = Pipe()
            do {
                try proc.run()
                let data = pipe.fileHandleForReading.readDataToEndOfFile()
                proc.waitUntilExit()
                let out = String(data: data, encoding: .utf8)
                DispatchQueue.main.async { completion?(out) }
            } catch {
                DispatchQueue.main.async { completion?(nil) }
            }
        }
    }

    @objc func refresh() {
        runCli(["status"]) { [weak self] output in
            guard let self = self, let output = output, let data = output.data(using: .utf8) else { return }
            if let decoded = try? JSONDecoder().decode(StatusResponse.self, from: data) {
                self.latest = decoded
                let enabled = decoded.config?.enabled ?? true
                let writeMode = decoded.config?.writeMode ?? false
                let pct = decoded.quota?.codex?.primary?.remaining
                    ?? decoded.quota?.codex?.secondary?.remaining
                    ?? decoded.quota?.antigravity?.pools?.first?.remaining
                self.updateButton(pct: pct, enabled: enabled, writeMode: writeMode)
                self.rebuildMenu()
            }
        }
    }

    func drawCircleIcon(pct: Int?, enabled: Bool) -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let img = NSImage(size: size, flipped: false) { rect in
            let center = NSPoint(x: rect.midX, y: rect.midY)
            let radius: CGFloat = 6.5
            let lineWidth: CGFloat = 2.2

            // Track ring
            let track = NSBezierPath()
            track.appendArc(withCenter: center, radius: radius, startAngle: 0, endAngle: 360, clockwise: false)
            track.lineWidth = lineWidth
            NSColor.labelColor.withAlphaComponent(0.22).setStroke()
            track.stroke()

            let clamped = CGFloat(max(0, min(100, pct ?? 100)))
            let color: NSColor
            if !enabled {
                color = NSColor.secondaryLabelColor
            } else if clamped <= 20 {
                color = NSColor.systemRed
            } else if clamped <= 40 {
                color = NSColor.systemOrange
            } else {
                color = NSColor.systemGreen
            }

            if clamped > 0 {
                let startAngle: CGFloat = 90
                let endAngle: CGFloat = 90 - (360 * clamped / 100.0)
                let arc = NSBezierPath()
                arc.appendArc(withCenter: center, radius: radius, startAngle: startAngle, endAngle: endAngle, clockwise: true)
                arc.lineWidth = lineWidth
                arc.lineCapStyle = .round
                color.setStroke()
                arc.stroke()
            }

            // Center status dot
            let dotRect = NSRect(x: center.x - 1.8, y: center.y - 1.8, width: 3.6, height: 3.6)
            color.setFill()
            NSBezierPath(ovalIn: dotRect).fill()
            return true
        }
        img.isTemplate = false
        return img
    }

    func updateButton(pct: Int?, enabled: Bool, writeMode: Bool) {
        guard let button = statusItem.button else { return }
        button.image = drawCircleIcon(pct: pct, enabled: enabled)
        button.imagePosition = .imageLeading
        let pctText = pct != nil ? "\(pct!)%" : "--"
        let modeSuffix = writeMode ? " WR" : ""
        button.title = enabled ? " \(pctText)\(modeSuffix)" : " OFF"
        button.font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium)
    }

    func rebuildMenu() {
        let menu = NSMenu()
        let cfg = latest?.config
        let quota = latest?.quota
        let ledger = latest?.ledger

        let title = NSMenuItem(title: "Anvil Router", action: nil, keyEquivalent: "")
        title.isEnabled = false
        menu.addItem(title)
        menu.addItem(NSMenuItem.separator())

        // Quota section
        if let p = quota?.codex?.primary, let rem = p.remaining {
            let rst = (p.resetsIn?.isEmpty == false) ? " (resets \(p.resetsIn!))" : ""
            let item = NSMenuItem(title: "Codex 5h: \(rem)% left\(rst)", action: nil, keyEquivalent: "")
            item.isEnabled = false
            menu.addItem(item)
        }
        if let s = quota?.codex?.secondary, let rem = s.remaining {
            let rst = (s.resetsIn?.isEmpty == false) ? " (resets \(s.resetsIn!))" : ""
            let item = NSMenuItem(title: "Codex 7d: \(rem)% left\(rst)", action: nil, keyEquivalent: "")
            item.isEnabled = false
            menu.addItem(item)
        }
        if let pools = quota?.antigravity?.pools {
            for pool in pools {
                if let label = pool.label, let rem = pool.remaining {
                    let item = NSMenuItem(title: "AGY \(label): \(rem)% left", action: nil, keyEquivalent: "")
                    item.isEnabled = false
                    menu.addItem(item)
                }
            }
        }
        let localStr = (quota?.local?.available == true) ? "Local LLM: Online (\(quota?.local?.model ?? ""))" : "Local LLM: Offline"
        let localItem = NSMenuItem(title: localStr, action: nil, keyEquivalent: "")
        localItem.isEnabled = false
        menu.addItem(localItem)

        if let l = ledger {
            let stats = NSMenuItem(
                title: "Calls: \(l.totalCalls ?? 0) · Reviews: \(l.crossReviews ?? 0) · DLP Caught: \(l.dlpRedactions ?? 0)",
                action: nil,
                keyEquivalent: ""
            )
            stats.isEnabled = false
            menu.addItem(stats)
        }

        menu.addItem(NSMenuItem.separator())

        // Quick Toggles
        let enabled = cfg?.enabled ?? true
        let toggleEnabled = NSMenuItem(title: enabled ? "Router: ON (Click to Pause)" : "Router: OFF (Click to Enable)", action: #selector(onToggleEnabled), keyEquivalent: "")
        toggleEnabled.target = self
        menu.addItem(toggleEnabled)

        let writeMode = cfg?.writeMode ?? false
        let toggleWrite = NSMenuItem(title: writeMode ? "Mode: WRITE (Click for Read-Only)" : "Mode: READ-ONLY (Click for Write)", action: #selector(onToggleWrite), keyEquivalent: "")
        toggleWrite.target = self
        menu.addItem(toggleWrite)

        let dlpSubmenu = NSMenu()
        let currentDlp = cfg?.dlpMode ?? "redact"
        for mode in ["redact", "local-only", "block"] {
            let mItem = NSMenuItem(title: mode, action: #selector(onSetDlp(_:)), keyEquivalent: "")
            mItem.target = self
            mItem.representedObject = mode
            mItem.state = (mode == currentDlp) ? .on : .off
            dlpSubmenu.addItem(mItem)
        }
        let dlpItem = NSMenuItem(title: "DLP Firewall: \(currentDlp)", action: nil, keyEquivalent: "")
        dlpItem.submenu = dlpSubmenu
        menu.addItem(dlpItem)

        menu.addItem(NSMenuItem.separator())

        let resetHealth = NSMenuItem(title: "Reset Backend Health", action: #selector(onResetHealth), keyEquivalent: "")
        resetHealth.target = self
        menu.addItem(resetHealth)

        let refreshItem = NSMenuItem(title: "Refresh Now", action: #selector(refresh), keyEquivalent: "r")
        refreshItem.target = self
        menu.addItem(refreshItem)

        menu.addItem(NSMenuItem.separator())

        let quitItem = NSMenuItem(title: "Quit Menu Bar", action: #selector(onQuit), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        statusItem.menu = menu
    }

    @objc func onToggleEnabled() {
        let next = (latest?.config?.enabled ?? true) ? "disable" : "enable"
        runCli([next]) { [weak self] _ in self?.refresh() }
    }

    @objc func onToggleWrite() {
        let next = (latest?.config?.writeMode ?? false) ? "read-only" : "write"
        runCli(["mode", next]) { [weak self] _ in self?.refresh() }
    }

    @objc func onSetDlp(_ sender: NSMenuItem) {
        guard let mode = sender.representedObject as? String else { return }
        runCli(["dlp", mode]) { [weak self] _ in self?.refresh() }
    }

    @objc func onResetHealth() {
        runCli(["reset-health"]) { [weak self] _ in self?.refresh() }
    }

    @objc func onQuit() {
        NSApplication.shared.terminate(nil)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AnvilMenuBarDelegate()
app.delegate = delegate
app.run()
