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
    case stimHost(URL)

    var appURL: URL? {
      if case .stimHost(let url) = self { return url }
      return nil
    }

    var isStimHost: Bool { appURL != nil }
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
    var classifyOwner: (_ serverOwned: Bool, _ stimdPid: Int32?) -> ServerPermissionOwner = {
      ServerPermissionOwner.classify(serverOwned: $0, stimdPid: $1)
    }
    var probeStimHost: @Sendable (URL) async -> StimHostPermissions.Status? = {
      await StimHostPermissions.probe(appURL: $0)
    }
    var requestStimHostPermissions: @Sendable (URL) async -> Void = {
      _ = await StimHostPermissions.requestPermissions(appURL: $0)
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
  @Published private(set) var hostPermissions: StimHostPermissions.Status?

  private let dependencies: Dependencies
  private var hostPermissionsAppURL: URL?
  private var probeTask: Task<Void, Never>?
  private var probeTaskID = 0
  private var probeTaskAppURL: URL?
  private var hostRefreshTask: Task<Void, Never>?
  private var hostRefreshTaskID = 0
  private var remoteProbeTask: Task<Void, Never>?
  private var remoteProbeTaskID = 0
  private var remoteProbeAppURL: URL?
  private var checkedRemoteStimHost: URL?

  init(dependencies: Dependencies = Dependencies()) {
    self.dependencies = dependencies
  }

  #if DEBUG
    init(
      screenRecording: Bool,
      accessibility: Bool,
      target: Target = .desktop,
      serverOwner: ServerPermissionOwner = .desktop,
      hostPermissions: StimHostPermissions.Status? = nil
    ) {
      self.dependencies = Dependencies()
      self.screenRecording = screenRecording
      self.accessibility = accessibility
      self.target = target
      self.serverOwner = serverOwner
      if let hostPermissions {
        self.hostPermissions = hostPermissions
        self.hostPermissionsAppURL = target.appURL
      } else if case .stimHost(let appURL) = target {
        self.hostPermissions = StimHostPermissions.Status(screenRecording: screenRecording, accessibility: accessibility)
        self.hostPermissionsAppURL = appURL
      }
    }
  #endif

  var targetDisplayName: String {
    switch target {
    case .desktop: return "Stim Desktop"
    case .stimHost(let appURL): return StimHostPermissions.displayName(for: appURL)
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

  func updateServerOwner(serverOwned: Bool, stimdPid: Int32?) {
    let owner = dependencies.classifyOwner(serverOwned, stimdPid)
    guard owner != serverOwner else { return }
    serverOwner = owner
    if case .stimHost(let appURL) = owner {
      if hostPermissionsAppURL != appURL {
        hostPermissions = nil
        hostPermissionsAppURL = nil
      }
    } else {
      hostRefreshTask?.cancel()
      hostRefreshTask = nil
      hostPermissions = nil
      hostPermissionsAppURL = nil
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

  @discardableResult
  func remoteViewerOpened(serverOwned: Bool, stimdPid: Int32?) -> Task<Void, Never>? {
    updateServerOwner(serverOwned: serverOwned, stimdPid: stimdPid)
    switch serverOwner {
    case .desktop:
      viewerOpened(serverOwned: true)
      return nil
    case .external:
      viewerOpened(serverOwned: false)
      return nil
    case .stimHost(let appURL):
      guard !dependencies.defaults.bool(forKey: Self.stimHostOfferedKey) else { return nil }
      if checkedRemoteStimHost == appURL { return nil }
      if let existing = remoteProbeTask, !existing.isCancelled, remoteProbeAppURL == appURL { return existing }
      remoteProbeTask?.cancel()
      remoteProbeTaskID += 1
      let id = remoteProbeTaskID
      remoteProbeAppURL = appURL
      let probe = dependencies.probeStimHost
      let task = Task { [weak self] in
        let status = await probe(appURL)
        guard !Task.isCancelled, let self, self.remoteProbeTaskID == id else { return }
        self.remoteProbeTask = nil
        self.remoteProbeAppURL = nil
        guard let status else { return }
        self.applyHostPermissions(status, for: appURL)
        if status.screenRecording {
          self.checkedRemoteStimHost = appURL
          return
        }
        guard !self.dependencies.defaults.bool(forKey: Self.stimHostOfferedKey) else { return }
        self.dependencies.defaults.set(true, forKey: Self.stimHostOfferedKey)
        self.openStimHostSetup(appURL: appURL, initialStatus: status)
      }
      remoteProbeTask = task
      return task
    }
  }

  @discardableResult
  func refreshHostPermissions(serverOwned: Bool, stimdPid: Int32?) -> Task<Void, Never>? {
    updateServerOwner(serverOwned: serverOwned, stimdPid: stimdPid)
    guard case .stimHost(let appURL) = serverOwner else { return nil }
    hostRefreshTask?.cancel()
    hostRefreshTaskID += 1
    let id = hostRefreshTaskID
    let probe = dependencies.probeStimHost
    let task = Task { [weak self] in
      let status = await probe(appURL)
      guard !Task.isCancelled, let self, self.hostRefreshTaskID == id else { return }
      self.hostRefreshTask = nil
      guard self.serverOwner == .stimHost(appURL: appURL), let status else { return }
      self.applyHostPermissions(status, for: appURL)
    }
    hostRefreshTask = task
    return task
  }

  func openSetup() {
    cancelProbe()
    target = .desktop
    refresh()
    showsSetup = true
  }

  func openStimHostSetup(appURL: URL) {
    openStimHostSetup(appURL: appURL, initialStatus: nil)
  }

  private func openStimHostSetup(appURL: URL, initialStatus: StimHostPermissions.Status?) {
    cancelProbe()
    target = .stimHost(appURL)
    if case .stimHost = serverOwner {
    } else {
      serverOwner = .stimHost(appURL: appURL)
    }
    if let initialStatus {
      hostPermissions = initialStatus
      hostPermissionsAppURL = appURL
      screenRecording = initialStatus.screenRecording
      accessibility = initialStatus.accessibility
      revision += 1
    } else if hostPermissionsAppURL == appURL, let cached = hostPermissions {
      screenRecording = cached.screenRecording
      accessibility = cached.accessibility
      refresh()
    } else {
      screenRecording = false
      accessibility = false
      refresh()
    }
    showsSetup = true
  }

  @discardableResult
  func refresh() -> Task<Void, Never>? {
    switch target {
    case .desktop:
      cancelProbe()
      let status = dependencies.desktopPermissions()
      screenRecording = status.screenRecording
      accessibility = status.accessibility
      revision += 1
      return nil
    case .stimHost(let appURL):
      return startStimHostProbe(appURL: appURL, forceRevision: true)
    }
  }

  @discardableResult
  func poll() -> Task<Void, Never>? {
    switch target {
    case .desktop:
      cancelProbe()
      let status = dependencies.desktopPermissions()
      guard status.screenRecording != screenRecording || status.accessibility != accessibility else { return nil }
      screenRecording = status.screenRecording
      accessibility = status.accessibility
      revision += 1
      return nil
    case .stimHost(let appURL):
      if let existing = probeTask, !existing.isCancelled, probeTaskAppURL == appURL { return existing }
      return startStimHostProbe(appURL: appURL, forceRevision: false)
    }
  }

  func requestScreenRecording() {
    switch target {
    case .desktop:
      dependencies.requestDesktopScreenRecording()
      poll()
    case .stimHost(let appURL):
      requestStimHostPermissions(appURL: appURL)
    }
  }

  func requestControl() {
    switch target {
    case .desktop:
      dependencies.requestDesktopControl()
      poll()
    case .stimHost(let appURL):
      requestStimHostPermissions(appURL: appURL)
    }
  }

  func openSettings(_ pane: String) {
    guard let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)") else { return }
    NSWorkspace.shared.open(url)
  }

  private func cancelProbe() {
    probeTask?.cancel()
    probeTask = nil
    probeTaskAppURL = nil
  }

  private func startStimHostProbe(appURL: URL, forceRevision: Bool) -> Task<Void, Never> {
    probeTask?.cancel()
    probeTaskID += 1
    let id = probeTaskID
    probeTaskAppURL = appURL
    let probe = dependencies.probeStimHost
    let task = Task { [weak self] in
      let status = await probe(appURL)
      guard !Task.isCancelled, let self, self.probeTaskID == id else { return }
      self.probeTask = nil
      self.probeTaskAppURL = nil
      guard let status else { return }
      self.applyHostPermissions(status, for: appURL, forceRevision: forceRevision)
    }
    probeTask = task
    return task
  }

  private func applyHostPermissions(
    _ status: StimHostPermissions.Status, for appURL: URL, forceRevision: Bool = false
  ) {
    hostPermissions = status
    hostPermissionsAppURL = appURL
    guard target == .stimHost(appURL) else { return }
    if forceRevision || status.screenRecording != screenRecording || status.accessibility != accessibility {
      screenRecording = status.screenRecording
      accessibility = status.accessibility
      revision += 1
    }
  }

  private func requestStimHostPermissions(appURL: URL) {
    let request = dependencies.requestStimHostPermissions
    Task { [weak self] in
      await request(appURL)
      self?.poll()
    }
  }
}
