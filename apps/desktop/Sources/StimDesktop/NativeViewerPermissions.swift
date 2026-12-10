import AppKit
import ApplicationServices
import Combine
import CoreGraphics
import Foundation
import StimKit

@MainActor
final class NativeViewerPermissions: ObservableObject {
  enum Target: Equatable {
    case desktop
    case stimHost(name: String, appURL: URL?)

    var appURL: URL? {
      if case .stimHost(_, let url) = self { return url }
      return nil
    }

    var isStimHost: Bool {
      if case .stimHost = self { return true }
      return false
    }
  }

  struct Dependencies {
    var defaults: UserDefaults = .standard
    var desktopPermissions: () -> StimHostPermissions.Status = {
      StimHostPermissions.Status(
        screenRecording: CGPreflightScreenCaptureAccess(),
        accessibility: AXIsProcessTrusted() && CGPreflightPostEventAccess())
    }
    var requestDesktopScreenRecording: () -> Void = {
      if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
    }
    var requestDesktopControl: () -> Void = {
      if !AXIsProcessTrusted() {
        _ = AXIsProcessTrustedWithOptions(
          [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
      } else if !CGPreflightPostEventAccess() {
        _ = CGRequestPostEventAccess()
      }
    }
    var installedAppURL: (String) -> URL? = { StimHostPermissions.installedAppURL(named: $0) }
    var probeServerHealth: @Sendable (Int) async -> ServerHealth.HostApp? = { port in
      guard case .ready(let health) = await StimServerCLI.health(port: port) else { return nil }
      return health.host
    }
    var requestStimHostPermissions: @Sendable (URL) async -> Void = {
      _ = await StimHostPermissions.requestPermissions(appURL: $0)
    }
    var openSystemSettings: (String) -> Void = { pane in
      guard let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)") else { return }
      NSWorkspace.shared.open(url)
    }
  }

  static let shared = NativeViewerPermissions()
  static let offeredKey = "nativeViewerPermissionsOffered"
  static let stimHostOfferedKey = "stimHostViewerPermissionsOffered"

  @Published var showsSetup = false
  @Published private(set) var target: Target = .desktop
  @Published private(set) var screenRecording = false
  @Published private(set) var accessibility = false
  @Published private(set) var revision = 0
  @Published private(set) var serverOwner: ServerPermissionOwner = .desktop
  @Published private(set) var liveHostPermissions: StimHostPermissions.Status?
  private(set) var liveNetPort: Int?

  private let dependencies: Dependencies
  private var pollTask: Task<Void, Never>?
  private var pollGeneration = 0

  init(dependencies: Dependencies = Dependencies()) {
    self.dependencies = dependencies
  }

  #if DEBUG
    init(
      screenRecording: Bool,
      accessibility: Bool,
      target: Target = .desktop,
      serverOwner: ServerPermissionOwner = .desktop,
      liveHostPermissions: StimHostPermissions.Status? = nil
    ) {
      self.dependencies = Dependencies()
      self.screenRecording = screenRecording
      self.accessibility = accessibility
      self.target = target
      self.serverOwner = serverOwner
      if let liveHostPermissions {
        self.liveHostPermissions = liveHostPermissions
      } else if case .stimHost = target {
        self.liveHostPermissions = StimHostPermissions.Status(
          screenRecording: screenRecording, accessibility: accessibility)
      }
    }
  #endif

  var targetDisplayName: String {
    switch target {
    case .desktop: return "Stim Desktop"
    case .stimHost(let name, _): return name.isEmpty ? "Stim Host" : name
    }
  }

  var screenPermissionTitle: String {
    if #available(macOS 15, *) { return "Screen & System Audio Recording" }
    return "Screen Recording"
  }

  var controlPermissionTitle: String {
    if #available(macOS 27, *) { return "Device Control and Data Access" }
    return "Accessibility"
  }

  var controlPermissionAlias: String? {
    if #available(macOS 27, *) { return "Named Accessibility on macOS 26 and earlier." }
    return nil
  }

  var screenPermissionAlias: String? {
    if #available(macOS 15, *) { return "Named Screen Recording on macOS 14." }
    return nil
  }

  func updateServerNetPort(_ netPort: Int?) {
    guard netPort != liveNetPort || liveHostPermissions != nil || pollTask != nil else { return }
    cancelPoll()
    liveNetPort = netPort
    liveHostPermissions = nil
  }

  func updateServerHealth(_ health: ServerHealth?, owned: Bool, netPort: Int?) {
    guard let health else {
      if serverOwner != .desktop || liveHostPermissions != nil || liveNetPort != nil || pollTask != nil {
        cancelPoll()
        serverOwner = .desktop
        liveHostPermissions = nil
        liveNetPort = nil
      }
      return
    }
    let owner = ServerPermissionOwner.classify(
      serverOwned: owned, host: health.host, appURL: dependencies.installedAppURL)
    if owner != serverOwner || netPort != liveNetPort {
      cancelPoll()
    }
    serverOwner = owner
    liveNetPort = netPort
    if let host = health.host {
      let status = StimHostPermissions.Status(
        screenRecording: host.screenRecording, accessibility: host.accessibility)
      liveHostPermissions = status
      if case .stimHost(let targetName, _) = target, targetName == host.name {
        screenRecording = status.screenRecording
        accessibility = status.accessibility
      }
    } else {
      liveHostPermissions = nil
    }
  }

  func viewerOpened(serverOwned: Bool? = nil) {
    if let serverOwned {
      serverOwner = serverOwned ? .desktop : .external
    }
    guard !dependencies.defaults.bool(forKey: Self.offeredKey) else { return }
    dependencies.defaults.set(true, forKey: Self.offeredKey)
    openSetup()
  }

  func remoteViewerOpened(health: ServerHealth, owned: Bool, netPort: Int?) {
    updateServerHealth(health, owned: owned, netPort: netPort)
    switch serverOwner {
    case .desktop:
      viewerOpened(serverOwned: true)
    case .external:
      viewerOpened(serverOwned: false)
    case .stimHost(let name, let appURL):
      guard let host = health.host, !host.screenRecording else { return }
      guard !dependencies.defaults.bool(forKey: Self.stimHostOfferedKey) else { return }
      dependencies.defaults.set(true, forKey: Self.stimHostOfferedKey)
      openStimHostSetup(
        name: name, appURL: appURL,
        permissions: StimHostPermissions.Status(
          screenRecording: host.screenRecording, accessibility: host.accessibility))
    }
  }

  func openSetup() {
    cancelPoll()
    target = .desktop
    refresh()
    showsSetup = true
  }

  func openStimHostSetup(name: String, appURL: URL?, permissions: StimHostPermissions.Status? = nil) {
    cancelPoll()
    target = .stimHost(name: name, appURL: appURL)
    if let permissions {
      screenRecording = permissions.screenRecording
      accessibility = permissions.accessibility
    } else if case .stimHost(let liveName, _) = serverOwner, liveName == name, let liveHostPermissions {
      screenRecording = liveHostPermissions.screenRecording
      accessibility = liveHostPermissions.accessibility
      poll()
    } else {
      screenRecording = false
      accessibility = false
      poll()
    }
    showsSetup = true
  }

  @discardableResult
  func refresh() -> Task<Void, Never>? {
    switch target {
    case .desktop:
      cancelPoll()
      let status = dependencies.desktopPermissions()
      screenRecording = status.screenRecording
      accessibility = status.accessibility
      revision += 1
      return nil
    case .stimHost:
      return poll()
    }
  }

  @discardableResult
  func poll() -> Task<Void, Never>? {
    switch target {
    case .desktop:
      cancelPoll()
      let status = dependencies.desktopPermissions()
      guard status.screenRecording != screenRecording || status.accessibility != accessibility else { return nil }
      screenRecording = status.screenRecording
      accessibility = status.accessibility
      revision += 1
      return nil
    case .stimHost(let name, _):
      guard let port = liveNetPort, case .stimHost(let liveName, _) = serverOwner, liveName == name else { return nil }
      if let existing = pollTask, !existing.isCancelled { return existing }
      return startStimHostPoll(port: port, expectedName: name)
    }
  }

  @discardableResult
  func requestScreenRecording() -> Task<Void, Never>? {
    switch target {
    case .desktop:
      dependencies.requestDesktopScreenRecording()
      poll()
      return nil
    case .stimHost(_, let appURL):
      guard let appURL else {
        openSettings("Privacy_ScreenCapture")
        return nil
      }
      return requestStimHostPermissions(appURL: appURL)
    }
  }

  @discardableResult
  func requestControl() -> Task<Void, Never>? {
    switch target {
    case .desktop:
      dependencies.requestDesktopControl()
      poll()
      return nil
    case .stimHost(_, let appURL):
      guard let appURL else {
        openSettings("Privacy_Accessibility")
        return nil
      }
      return requestStimHostPermissions(appURL: appURL)
    }
  }

  func openSettings(_ pane: String) {
    dependencies.openSystemSettings(pane)
  }

  private func cancelPoll() {
    pollGeneration += 1
    pollTask?.cancel()
    pollTask = nil
  }

  private func startStimHostPoll(port: Int, expectedName: String) -> Task<Void, Never> {
    pollTask?.cancel()
    pollGeneration += 1
    let generation = pollGeneration
    let probe = dependencies.probeServerHealth
    let task = Task { [weak self] in
      let host = await probe(port)
      guard !Task.isCancelled, let self, self.pollGeneration == generation else { return }
      self.pollTask = nil
      guard let host,
        self.liveNetPort == port,
        case .stimHost(let liveName, _) = self.serverOwner,
        liveName == expectedName,
        host.name == expectedName
      else { return }
      let status = StimHostPermissions.Status(
        screenRecording: host.screenRecording, accessibility: host.accessibility)
      self.liveHostPermissions = status
      if case .stimHost(let targetName, _) = self.target, targetName == expectedName {
        self.screenRecording = status.screenRecording
        self.accessibility = status.accessibility
      }
    }
    pollTask = task
    return task
  }

  private func requestStimHostPermissions(appURL: URL) -> Task<Void, Never> {
    let request = dependencies.requestStimHostPermissions
    return Task { [weak self] in
      await request(appURL)
      guard !Task.isCancelled else { return }
      await self?.poll()?.value
    }
  }
}
