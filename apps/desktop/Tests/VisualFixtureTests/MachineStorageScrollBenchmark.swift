#if DEBUG
  import AppKit
  import StimKit
  import StimStores
  import SwiftUI
  import XCTest

  @testable import StimDesktop

  /// Scrolls the Machine page's Storage tab over a large report and prints the cost of each scroll step.
  final class MachineStorageScrollBenchmark: XCTestCase {
    static let bigRepository = "/Users/fixture/dev/big-app"

    @MainActor func testStorageTabScrollCost() async throws {
      guard ProcessInfo.processInfo.environment["STIM_MACHINE_SCROLL_BENCH"] != nil else {
        throw XCTSkip("Set STIM_MACHINE_SCROLL_BENCH=1 to measure scrolling the Storage tab over 261 worktrees.")
      }
      _ = NSApplication.shared
      BrandAssets.registerFonts()
      for width in [1100, 800] as [CGFloat] {
        try await measure(width: width)
      }
    }

    @MainActor private func measure(width: CGFloat) async throws {
      let defaults = UserDefaults.standard
      let keys = ["machine.free", "machine.projects", "machine.devices", "machine.runtimes", "machine.otherTools"]
      for id in keys {
        defaults.set(false, forKey: AppPreferences.Key.sectionCollapsed(id))
        defaults.set(true, forKey: AppPreferences.Key.sectionShowsAll(id))
      }
      defer {
        for id in keys {
          defaults.removeObject(forKey: AppPreferences.Key.sectionCollapsed(id))
          defaults.removeObject(forKey: AppPreferences.Key.sectionShowsAll(id))
        }
      }
      let (payload, report) = try Self.fixture()
      let status = StatusStore(fixture: payload)
      let gc = GcReportStore(fixture: report)
      let blocked = Task { ["PATH": "/nonexistent"] }
      let metrics = MetricsStore(status: status, gc: gc, disks: DiskVolumeStore(status: status))
      let storage = StorageStore(status: status, environment: blocked)
      storage.refresh()
      let deadline = Date().addingTimeInterval(StorageStore.duTimeout + 10)
      while storage.measuring || storage.measuredAt == nil, Date() < deadline {
        try await Task.sleep(for: .milliseconds(100))
      }
      let actions = ActionCenter(fixtureAction: { _ in })
      let machines = BuildMachinesModel(
        environment: blocked,
        settings: MachineSettingsStore(
          read: { throw CancellationError() }, write: { _, _, _, _ in throw CancellationError() }),
        statsReader: StatsReader(environment: blocked, server: { nil }), localStim: { nil },
        request: { _, _ in throw CancellationError() })
      let suite = "MachineStorageScrollBenchmark.\(UUID().uuidString)"
      defer { UserDefaults().removePersistentDomain(forName: suite) }
      let view = MachineView(
        buildMachines: machines, status: status, metrics: metrics, gc: gc, storage: storage,
        pressure: DaemonPressureMonitor(status: status, actions: actions),
        tips: TipCoordinator(status: status, machines: machines, defaults: UserDefaults(suiteName: suite)!),
        selectedTab: .storage, expanded: [Self.bigRepository]
      )
      .environmentObject(actions)
      .environment(\.locale, Locale(identifier: "en_US"))
      .transaction { $0.disablesAnimations = true }

      let size = CGSize(width: width, height: 900)
      let window = NSWindow(
        contentRect: CGRect(origin: .zero, size: size), styleMask: [.titled, .resizable], backing: .buffered, defer: false)
      window.isReleasedWhenClosed = false
      defer { window.close() }
      let clock = ContinuousClock()
      let hosting = NSHostingView(rootView: view)
      hosting.frame = CGRect(origin: .zero, size: size)
      let opened = clock.now
      window.contentView = hosting
      window.orderFront(nil)
      Self.settle(hosting)
      let firstLayout = opened.duration(to: clock.now)
      try await Task.sleep(for: .seconds(2))
      Self.settle(hosting)

      let scroll = try XCTUnwrap(Self.scrollView(in: hosting), "The Machine page has no scroll view.")
      let realized = Self.descendants(of: hosting).count
      var limit: CGFloat { (scroll.documentView?.frame.height ?? 0) - scroll.contentView.bounds.height }
      var steps: [Double] = []
      var maxRealized = realized
      for down in [true, false] {
        var offset: CGFloat = down ? 0 : limit
        while down ? offset <= limit : offset >= 0 {
          let start = clock.now
          scroll.contentView.scroll(to: NSPoint(x: 0, y: offset))
          scroll.reflectScrolledClipView(scroll.contentView)
          Self.settle(hosting)
          steps.append(Self.milliseconds(start.duration(to: clock.now)))
          offset += down ? 40 : -40
        }
        maxRealized = max(maxRealized, Self.descendants(of: hosting).count)
      }
      let content = scroll.documentView?.frame.height ?? 0
      XCTAssertGreaterThan(content, 5000, "The Storage tab did not render the expanded worktree list.")
      let sorted = steps.sorted()
      func percentile(_ p: Double) -> Double { sorted[min(sorted.count - 1, Int(Double(sorted.count) * p))] }
      print(
        String(
          format:
            "MACHINE_SCROLL_BENCH width=%.0f estimatedHeight=%.0f firstLayoutMs=%.1f views=%d maxViews=%d steps=%d medianMs=%.2f p95Ms=%.2f maxMs=%.2f over16ms=%d",
          width, content, Self.milliseconds(firstLayout), realized, maxRealized, steps.count, percentile(0.5),
          percentile(0.95), sorted.last ?? 0, steps.filter { $0 > 16.7 }.count))
    }

    @MainActor private static func settle(_ view: NSView) {
      RunLoop.main.run(until: Date())
      CATransaction.flush()
      view.layoutSubtreeIfNeeded()
      view.displayIfNeeded()
    }

    private static func milliseconds(_ duration: Duration) -> Double {
      Double(duration.components.seconds) * 1000 + Double(duration.components.attoseconds) / 1e15
    }

    @MainActor private static func descendants(of view: NSView) -> [NSView] {
      view.subviews + view.subviews.flatMap { descendants(of: $0) }
    }

    @MainActor private static func scrollView(in view: NSView) -> NSScrollView? {
      descendants(of: view).compactMap { $0 as? NSScrollView }.max {
        $0.documentView?.frame.height ?? 0 < $1.documentView?.frame.height ?? 0
      }
    }

    /// 261 workspaces: a checkout plus 110 linked worktrees in one repository, and 15 repositories with a checkout
    /// and 9 worktrees each.
    static func fixture() throws -> (StatusPayload, GcReport) {
      var environments: [[String: Any]] = []
      var linked: [[String: Any]] = []
      var outputs: [[String: Any]] = []
      var logs: [[String: Any]] = []
      var devices: [[String: Any]] = []
      let repositories = [(bigRepository, 110)] + (1...15).map { ("/Users/fixture/dev/app-\($0)", 9) }
      var index = 0
      for (repository, count) in repositories {
        environments.append(["path": repository, "live": false, "warnings": []])
        for n in 1...count {
          index += 1
          let path = "\(repository)/.worktrees/feature-\(n)"
          let modules = Double(50_000_000 + index * 3_000_000)
          environments.append([
            "path": path, "live": false, "warnings": [],
            "worktree": ["path": path, "branch": "feature-\(n)", "repository": repository],
            "disk": ["nodeModulesBytes": modules * 4, "nodeModulesPrivateBytes": modules],
          ])
          var tree: [String: Any] = ["path": path, "idleDays": index % 12, "willRemove": index % 3 == 0]
          if index % 3 == 0 { tree["mergedInto"] = "origin/main" }
          if index % 3 == 1 {
            tree["pullRequest"] = [
              "number": 1000 + index, "state": "open", "url": "https://example.com/pull/\(1000 + index)", "containsHead": true,
            ]
          }
          linked.append(tree)
          outputs.append([
            "dir": "/Users/fixture/.stim/workspaces/w\(index)", "projectRoot": path, "bytes": 20_000_000 + index * 1_500_000,
            "willClear": index % 2 == 0, "idleDays": index % 12,
          ])
          logs.append([
            "dir": "/Users/fixture/.stim/workspaces/w\(index)", "projectRoot": path, "bytes": 2_000_000 + index * 200_000,
            "trimBytes": index % 9 == 0 ? 20_000_000 : 0, "willTrim": index % 9 == 0,
          ])
          if index % 5 == 0 {
            devices.append([
              "kind": "ios", "id": String(format: "00000000-0000-0000-0000-%012d", index), "name": "stim-feature-\(index)",
              "runtime": "com.apple.CoreSimulator.SimRuntime.iOS-27-0", "bytes": 3_000_000_000 + index * 10_000_000,
              "owner": "workspace", "project": path, "slot": "default",
            ])
          }
        }
      }
      let gc: [String: Any] = [
        "sections": [
          "linkedWorktrees": linked, "workspaceBuildOutputs": outputs, "workspaceLogs": logs,
          "caches": (1...5).map {
            ["name": "Cache \($0)", "dir": "/Users/fixture/Library/Caches/tool-\($0)", "bytes": $0 * 900_000_000]
          },
        ],
        "inventory": [
          "notices": [], "devices": devices,
          "runtimes": [
            [
              "identifier": "R27", "runtimeIdentifier": "com.apple.CoreSimulator.SimRuntime.iOS-27-0", "version": "27.0",
              "bytes": 9_000_000_000, "deviceCount": devices.count, "command": "xcrun simctl runtime delete R27",
            ]
          ],
          "systemImages": [],
        ],
      ]
      let decoder = JSONDecoder()
      let payload = try decoder.decode(
        StatusPayload.self, from: JSONSerialization.data(withJSONObject: ["environments": environments]))
      let report = try decoder.decode(GcReport.self, from: JSONSerialization.data(withJSONObject: gc))
      return (payload, report)
    }
  }
#endif
