#if DEBUG
  import AppKit
  import StimKit
  import StimStores
  import SwiftUI
  import XCTest

  @testable import StimDesktop

  final class StorageScreenshotTests: XCTestCase {
    @MainActor func testStorageDevicesAndRuntimesScreenshots() throws {
      guard let directory = ProcessInfo.processInfo.environment["STIM_STORAGE_SHOTS"] else {
        throw XCTSkip("Set STIM_STORAGE_SHOTS to render the Storage devices and runtimes fixtures.")
      }
      _ = NSApplication.shared
      BrandAssets.registerFonts()
      try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)

      let threeHoursAgo = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-3 * 3600))
      let twelveHoursAgo = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-12 * 3600))
      let twoDaysAgo = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-48 * 3600))

      let statusJson = """
        {
          "environments": [
            {"path":"/Users/dev/react-native-hinges","live":true,"warnings":[]},
            {"path":"/Users/dev/mobile-app-extra-long-branch-name","live":false,"warnings":[]}
          ],
          "unprovisionedWorktrees": []
        }
        """
      let gcJson = """
        {
          "sections": {},
          "inventory": {
            "notices": [],
            "devices": [
              {
                "kind": "android", "id": "stim-react-native-hinges-fold3-camera",
                "name": "stim-react-native-hinges-fold3-camera", "model": "pixel_fold",
                "runtime": "system-images;android-36;google_apis;arm64-v8a",
                "lastUsedAt": "\(threeHoursAgo)", "bytes": 6400000000,
                "directory": "/Users/dev/.android/avd/stim-react-native-hinges-fold3-camera.avd",
                "owner": "workspace", "project": "/Users/dev/react-native-hinges", "slot": "fold3-camera"
              },
              {
                "kind": "ios", "id": "SIM-LONG-1",
                "name": "stim-mobile-app-extra-long-branch-name", "model": "iPhone 17 Pro",
                "runtime": "com.apple.CoreSimulator.SimRuntime.iOS-27-1",
                "lastUsedAt": "\(twelveHoursAgo)", "bytes": 4120000000,
                "owner": "workspace", "project": "/Users/dev/mobile-app-extra-long-branch-name", "slot": "tablet-landscape"
              },
              {
                "kind": "ios", "id": "SIM-PARKED-1",
                "name": "stim-parked-iphone", "model": "iPhone 17",
                "runtime": "com.apple.CoreSimulator.SimRuntime.iOS-27-1",
                "lastUsedAt": "\(twoDaysAgo)", "bytes": 3100000000,
                "owner": "parked"
              },
              {
                "kind": "ios", "id": "SIM-USER-1",
                "name": "iPhone 17 Pro", "model": "iPhone 17 Pro",
                "runtime": "com.apple.CoreSimulator.SimRuntime.iOS-27-1",
                "lastUsedAt": "\(threeHoursAgo)", "bytes": 2800000000,
                "owner": "user"
              }
            ],
            "runtimes": [
              {
                "identifier": "7C099809-1234-5678-9ABC-DEF012345678",
                "runtimeIdentifier": "com.apple.CoreSimulator.SimRuntime.iOS-18-3-1",
                "version": "18.3.1", "build": "22D8075", "bytes": 8710000000,
                "deviceCount": 0, "command": "xcrun simctl runtime delete 7C099809-1234-5678-9ABC-DEF012345678"
              },
              {
                "identifier": "BE1BB4FA-1234-5678-9ABC-DEF012345678",
                "runtimeIdentifier": "com.apple.CoreSimulator.SimRuntime.iOS-27-1",
                "version": "27.1", "build": "24B501", "bytes": 7870000000,
                "deviceCount": 3, "command": "xcrun simctl runtime delete BE1BB4FA-1234-5678-9ABC-DEF012345678"
              },
              {
                "identifier": "com.apple.CoreSimulator.SimRuntime.iOS-17-5",
                "runtimeIdentifier": "com.apple.CoreSimulator.SimRuntime.iOS-17-5",
                "version": "17.5", "build": "21F79", "bytes": 6900000000,
                "deviceCount": 0, "command": null
              }
            ],
            "systemImages": [
              {
                "package": "system-images;android-34;google_apis;arm64-v8a",
                "directory": "/Users/dev/Library/Android/sdk/system-images/android-34/google_apis/arm64-v8a",
                "avdCount": 0,
                "command": "sdkmanager --uninstall \\"system-images;android-34;google_apis;arm64-v8a\\""
              },
              {
                "package": "system-images;android-36;google_apis;arm64-v8a",
                "directory": "/Users/dev/Library/Android/sdk/system-images/android-36/google_apis/arm64-v8a",
                "avdCount": 1,
                "command": "sdkmanager --uninstall \\"system-images;android-36;google_apis;arm64-v8a\\""
              }
            ]
          }
        }
        """

      let statusPayload = try JSONDecoder().decode(StatusPayload.self, from: Data(statusJson.utf8))
      let gcReport = try JSONDecoder().decode(GcReport.self, from: Data(gcJson.utf8))
      let envTask = Task<[String: String], Never> { [:] }
      let status = StatusStore(fixture: statusPayload)
      let gc = GcReportStore(fixture: gcReport)
      let metrics = MetricsStore(status: status, gc: gc, disks: DiskVolumeStore(status: status))
      let storage = StorageStore(status: status, environment: envTask)
      let actions = ActionCenter(fixtureAction: { _ in })
      let pressure = DaemonPressureMonitor(status: status, actions: actions)
      let settings = MachineSettingsStore(environment: envTask, server: { nil }, actions: { nil })
      let buildMachines = BuildMachinesModel(
        environment: envTask, settings: settings, statsReader: StatsReader(environment: envTask, server: { nil }))
      let tips = TipCoordinator(status: status, machines: buildMachines)
      let paths = StoragePaths(home: "/Users/dev")
      let disk = DiskMeasurements(
        sizes: [
          "/Users/dev/.android/avd/stim-react-native-hinges-fold3-camera.avd": 6_400_000_000,
          "/Users/dev/.android/avd": 6_400_000_000,
          "/Users/dev/Library/Android/sdk/system-images/android-34/google_apis/arm64-v8a": 3_420_000_000,
          "/Users/dev/Library/Android/sdk/system-images/android-36/google_apis/arm64-v8a": 3_810_000_000,
          "/Users/dev/Library/Android/sdk/system-images": 7_230_000_000,
        ])
      let report = StorageReport.make(
        environments: statusPayload.environments, unprovisioned: [], gc: gcReport, disk: disk, paths: paths,
        projectRoots: status.projects.mapValues(\.root))

      let machineView = MachineView(
        buildMachines: buildMachines, status: status, metrics: metrics, gc: gc, storage: storage, pressure: pressure,
        tips: tips, fixtureStorageSections: report)

      for (label, width) in [("wide", CGFloat(960)), ("compact", CGFloat(760))] {
        for dark in [false, true] {
          let root =
            machineView
            .environmentObject(actions)
            .font(.stim(.body))
            .foregroundStyle(Palette.text)
            .background(Palette.background)
            .environment(\.colorScheme, dark ? .dark : .light)
          let host = NSHostingView(rootView: root)
          host.frame = NSRect(x: 0, y: 0, width: width, height: 760)
          host.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
          let window = NSWindow(contentRect: host.frame, styleMask: [.titled], backing: .buffered, defer: false)
          window.appearance = host.appearance
          window.contentView = host
          host.layoutSubtreeIfNeeded()
          RunLoop.current.run(until: Date().addingTimeInterval(0.3))
          let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds), "did not render")
          host.cacheDisplay(in: host.bounds, to: rep)
          let png = try XCTUnwrap(rep.representation(using: .png, properties: [:]))
          try png.write(
            to: URL(fileURLWithPath: directory).appendingPathComponent("storage-\(label)-\(dark ? "dark" : "light").png"))
        }
      }
    }
  }
#endif
