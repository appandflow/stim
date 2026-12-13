public struct WindowsApp: Decodable, Hashable, Sendable {
  public var launchId: String
  public var product: String
  public var displayName: String?
  public var state: String
  public var build: MacosApp.Build
  public var host: Host?

  public struct Host: Decodable, Hashable, Sendable {
    public var machine: String
    public var session: String
  }
}

extension DeviceRef {
  public var desktopBuild: MacosApp.Build? {
    switch self {
    case .macos(let app): app.build
    case .windows(let app): app.build
    default: nil
    }
  }
}
