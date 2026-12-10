import Foundation

/// Which macOS application owns the live `stimd` process for TCC permission attribution.
public enum ServerPermissionOwner: Equatable, Sendable {
  case desktop
  case stimHost(name: String, appURL: URL?)
  case external

  /// Classifies the owner from whether Stim Desktop spawned `stimd` and the host app reported by `GET /health`.
  public static func classify(
    serverOwned: Bool,
    host: ServerHealth.HostApp?,
    appURL: (String) -> URL? = { StimHostPermissions.installedAppURL(named: $0) }
  ) -> ServerPermissionOwner {
    if let host {
      return .stimHost(name: host.name, appURL: appURL(host.name))
    }
    return serverOwned ? .desktop : .external
  }
}

/// Discovers and requests macOS TCC permissions for `Stim Host.app` and `Stim Host Dev.app`.
public enum StimHostPermissions {
  public struct Status: Equatable, Sendable {
    public var screenRecording: Bool
    public var accessibility: Bool

    public init(screenRecording: Bool, accessibility: Bool) {
      self.screenRecording = screenRecording
      self.accessibility = accessibility
    }
  }

  public static let allowedHostNames = ["Stim Host", "Stim Host Dev"]

  /// The executable inside a `Stim Host.app` bundle.
  public static func executableURL(for appURL: URL) -> URL {
    appURL.appendingPathComponent("Contents/MacOS/stim-host")
  }

  /// Locates an installed `Stim Host.app` or `Stim Host Dev.app` matching `name` in `~/Applications` or `/Applications`.
  public static func installedAppURL(
    named name: String,
    home: String = NSHomeDirectory(),
    searchDirectories: [URL]? = nil
  ) -> URL? {
    guard allowedHostNames.contains(name) else { return nil }
    let bundleName = "\(name).app"
    let directories =
      searchDirectories ?? [
        URL(fileURLWithPath: home).appendingPathComponent("Applications"),
        URL(fileURLWithPath: "/Applications"),
      ]
    for directory in directories {
      let appURL = directory.appendingPathComponent(bundleName)
      if FileManager.default.isExecutableFile(atPath: executableURL(for: appURL).path) {
        return URL(fileURLWithPath: appURL.standardizedFileURL.path, isDirectory: false)
      }
    }
    return nil
  }

  // packages/server/host/stim-host.c requires getppid() == 1 so macOS attributes TCC prompts to Stim Host.app.
  public static func requestPermissionsRequest(appURL: URL, timeout: TimeInterval = 10) -> ProcessRequest {
    ProcessRequest("/usr/bin/open", ["-n", "-a", appURL.path, "--args", "request-permissions"], timeout: timeout)
  }

  /// Launches `Stim Host.app` through `/usr/bin/open` to trigger its macOS TCC permission prompts.
  @discardableResult
  public static func requestPermissions(appURL: URL) async -> Bool {
    (try? await requestPermissionsRequest(appURL: appURL).run())?.succeeded ?? false
  }
}
