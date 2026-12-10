import Darwin
import Foundation

/// Which macOS application owns the live `stimd` process for TCC permission attribution.
public enum ServerPermissionOwner: Equatable, Sendable {
  case desktop
  case stimHost(appURL: URL)
  case external

  /// Classifies the owner from whether Stim Desktop spawned `stimd` and the executable path of a parent or ancestor process.
  public static func classify(serverOwned: Bool, parentExecutablePath: String?) -> ServerPermissionOwner {
    if serverOwned { return .desktop }
    if let parentExecutablePath, let appURL = StimHostPermissions.appBundleURL(forExecutablePath: parentExecutablePath) {
      return .stimHost(appURL: appURL)
    }
    return .external
  }

  /// Classifies the owner of a live `stimd` PID by walking its parent chain via Darwin `proc_pidinfo` and `proc_pidpath`.
  public static func classify(serverOwned: Bool, stimdPid: Int32?) -> ServerPermissionOwner {
    if serverOwned { return .desktop }
    guard let stimdPid, stimdPid > 1 else { return .external }
    var current = stimdPid
    var visited: Set<Int32> = [current]
    for _ in 0..<8 {
      guard let parent = StimHostPermissions.parentPID(of: current), parent > 1, visited.insert(parent).inserted else {
        break
      }
      if let executable = StimHostPermissions.executablePath(of: parent),
        case .stimHost(let appURL) = classify(serverOwned: false, parentExecutablePath: executable)
      {
        return .stimHost(appURL: appURL)
      }
      current = parent
    }
    return .external
  }
}

/// Discovers, probes, and requests macOS TCC permissions for `Stim Host.app` (and `Stim Host Dev.app`).
public enum StimHostPermissions {
  public struct Status: Decodable, Equatable, Sendable {
    public var screenRecording: Bool
    public var accessibility: Bool

    public init(screenRecording: Bool, accessibility: Bool) {
      self.screenRecording = screenRecording
      self.accessibility = accessibility
    }
  }

  public static let bundleNames = ["Stim Host.app", "Stim Host Dev.app"]

  /// The executable inside a `Stim Host.app` bundle.
  public static func executableURL(for appURL: URL) -> URL {
    appURL.appendingPathComponent("Contents/MacOS/stim-host")
  }

  /// The user-facing name of a `Stim Host` bundle, such as `"Stim Host"` or `"Stim Host Dev"`.
  public static func displayName(for appURL: URL) -> String {
    let name = appURL.deletingPathExtension().lastPathComponent
    return name.isEmpty ? "Stim Host" : name
  }

  /// Extracts the enclosing `Stim Host.app` or `Stim Host Dev.app` bundle URL from a `stim-host` executable path.
  public static func appBundleURL(forExecutablePath path: String) -> URL? {
    guard !path.isEmpty else { return nil }
    let url = URL(fileURLWithPath: path).standardizedFileURL
    guard url.lastPathComponent == "stim-host" else { return nil }
    let macOSDir = url.deletingLastPathComponent()
    guard macOSDir.lastPathComponent == "MacOS" else { return nil }
    let contentsDir = macOSDir.deletingLastPathComponent()
    guard contentsDir.lastPathComponent == "Contents" else { return nil }
    let bundleURL = contentsDir.deletingLastPathComponent()
    guard bundleNames.contains(bundleURL.lastPathComponent) else { return nil }
    return URL(fileURLWithPath: bundleURL.path, isDirectory: false)
  }

  /// Locates an installed `Stim Host.app` or `Stim Host Dev.app` in `~/Applications` or `/Applications`.
  public static func installedAppURL(
    home: String = NSHomeDirectory(),
    searchDirectories: [URL]? = nil
  ) -> URL? {
    let directories =
      searchDirectories ?? [
        URL(fileURLWithPath: home).appendingPathComponent("Applications"),
        URL(fileURLWithPath: "/Applications"),
      ]
    for directory in directories {
      for name in bundleNames {
        let appURL = directory.appendingPathComponent(name)
        if FileManager.default.isExecutableFile(atPath: executableURL(for: appURL).path) {
          return URL(fileURLWithPath: appURL.standardizedFileURL.path, isDirectory: false)
        }
      }
    }
    return nil
  }

  /// Parses the JSON output of `stim-host permissions`.
  public static func parsePermissions(_ data: Data) -> Status? {
    try? JSONDecoder().decode(Status.self, from: data)
  }

  /// Probes `stim-host permissions` asynchronously off the main actor.
  public static func probe(appURL: URL, timeout: TimeInterval = 5) async -> Status? {
    let executable = executableURL(for: appURL).path
    guard FileManager.default.isExecutableFile(atPath: executable) else { return nil }
    let request = ProcessRequest(executable, ["permissions"], timeout: timeout)
    guard let result = try? await request.run(), result.succeeded else { return nil }
    return parsePermissions(result.stdout)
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

  static func parentPID(of pid: Int32) -> Int32? {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
    return Int32(exactly: info.pbi_ppid)
  }

  static func executablePath(of pid: Int32) -> String? {
    // Darwin's PROC_PIDPATHINFO_MAXSIZE is (4 * MAXPATHLEN), which Swift does not import as a constant macro.
    var buffer = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    let length = proc_pidpath(pid, &buffer, UInt32(buffer.count))
    guard length > 0 else { return nil }
    let bytes = buffer.prefix(Int(length)).map { UInt8(bitPattern: $0) }
    return String(decoding: bytes, as: UTF8.self)
  }
}
