import AppKit
import Combine
import Foundation
import StimKit
import StimStores
@preconcurrency import UserNotifications

/// Checks optional agent CLI setup and the local server, and drives the setup guide.
@MainActor
final class Onboarding: ObservableObject {
  struct Report: Equatable {
    var stim: CLICompatibility
    var stimPath: String?
    var stimOwner: PackageManager?
    var installers: [PackageManager]
    var defaultInstaller: PackageManager
    var viewerKeys: [String]
    var node: CLICompatibility
    var nodePath: String?
    var skillPath: String?
    /// `HOME` in Stim Desktop's environment, where the setup commands run and the skills CLI installs.
    var home: String
    var androidSDK: String?
    var javaHome: String?
  }

  enum PopupKind {
    case viewer
  }

  static let actionKey = "onboarding"

  @Published private(set) var report: Report?
  /// Dismissed for this launch only; a relaunch clears it, so a persisting problem returns.
  @Published private(set) var dismissedPopups: Set<PopupKind> = []
  @Published private(set) var setup = SetupChecks()
  @Published var showsGuide = false
  @Published var guideStep = SetupStep.welcome
  @Published private(set) var guideRuns: [StimCommand: ActionRun] = [:]
  @Published var projectFolder: String?
  @Published var installerChoice: PackageManager?
  /// The newest `stim` the npm registry listed at the last check, from a day-old cache until the next check.
  @Published private(set) var latestStim: SemanticVersion?
  private let releases = StimReleaseCache()
  private var fetchingLatest = false
  private let progress = SetupGuideProgress()
  private var launchDecided = false
  private let environment: Task<[String: String], Never>
  private let actions: ActionCenter
  private var phoneSubscription: AnyCancellable?

  init(environment: Task<[String: String], Never>, actions: ActionCenter) {
    self.environment = environment
    self.actions = actions
    latestStim = releases.latest
    let servesPhones = NotificationCenter.default.publisher(for: UserDefaults.didChangeNotification)
      .map { _ in UserDefaults.standard.bool(forKey: AppPreferences.Key.servesPhones) }
      .prepend(UserDefaults.standard.bool(forKey: AppPreferences.Key.servesPhones))
      .removeDuplicates()
    let server = ServerController.shared
    phoneSubscription = server.$state.combineLatest(server.$devices, servesPhones, server.$connectionRefusal)
      .receive(on: DispatchQueue.main)
      .sink { [weak self] state, devices, servesPhones, refusal in
        let health: ServerHealth? = if case .running(let health, _) = state { health } else { nil }
        self?.setup.phone = PhoneSetup(
          servesPhones: servesPhones, checkingListener: health?.isPlaceholder == true && refusal == nil,
          tailscaleRunning: health?.tailscaleRunning, routeState: health?.route?.state,
          hasPhone: devices.contains(where: \.isPhone))
      }
    Task { [weak self] in
      while !Task.isCancelled {
        self?.refreshLatestStim()
        try? await Task.sleep(for: .seconds(3600))
      }
    }
  }

  /// The version to offer the installed `stim`, nil when it is current or no package manager owns it.
  var stimUpdate: SemanticVersion? {
    report.flatMap { StimRelease.offer(installed: $0.stim, latest: latestStim, owner: $0.stimOwner) }
  }

  /// Asks the registry when the last answer is older than `interval` or older than the installed `stim`; offline
  /// leaves the cached answer and tries again later.
  func refreshLatestStim(interval: TimeInterval = StimRelease.checkInterval) {
    var installed: SemanticVersion?
    if case .compatible(let version)? = report?.stim { installed = version }
    guard !fetchingLatest,
      StimRelease.isDue(
        lastChecked: releases.checkedAt, now: Date(), interval: interval, installed: installed,
        cachedLatest: latestStim)
    else { return }
    fetchingLatest = true
    Task {
      defer { fetchingLatest = false }
      guard let latest = await StimRelease.fetch() else { return }
      releases.store(latest, at: Date())
      latestStim = latest
    }
  }

  func check() {
    let environment = environment
    Task {
      let environment = await environment.value
      let report = await Task.detached {
        let home = environment["HOME"].flatMap { $0.isEmpty ? nil : $0 } ?? NSHomeDirectory()
        let packages = await PackageManagerLayout.probe(environment: environment, home: home)
        let stim = SetupChecks.tool("stim", environment: environment)
        var versionOutput: String?
        if let stim,
          let result = try? await ProcessRequest(stim, ["--version"], cwd: home, environment: environment, timeout: 10).run(),
          result.succeeded
        {
          versionOutput = result.stdoutText
        }
        let compatibility = CLICompatibility.check(
          executable: stim, versionOutput: versionOutput, minimum: SetupChecks.stimMinimum)
        var node = await NodeRuntime.probe(environment: environment, home: home)
        if node?.isSupported != true, let managed = ManagedNode.installed(EngineRoot(environment: environment, home: home)) {
          node = managed
        }
        let nodePath = node?.path ?? SetupChecks.tool("node", environment: environment)
        let skillPath = SetupChecks.installedSkill(home: home) {
          FileManager.default.fileExists(atPath: $0)
        }
        return Report(
          stim: compatibility,
          stimPath: stim,
          stimOwner: stim.flatMap { packages.owner(ofExecutable: $0) },
          installers: packages.installed,
          defaultInstaller: packages.defaultInstaller(path: environment["PATH"] ?? ""),
          viewerKeys: [],
          node: CLICompatibility.check(
            executable: nodePath, versionOutput: node?.version, minimum: SetupChecks.nodeMinimum),
          nodePath: nodePath,
          skillPath: skillPath,
          home: home,
          androidSDK: MachineCheck.androidSDK(environment: environment, home: home) {
            FileManager.default.fileExists(atPath: $0)
          },
          javaHome: environment["JAVA_HOME"].flatMap { $0.isEmpty ? nil : $0 })
      }.value
      self.report = report
      refreshLatestStim()
      setup.stim = report.stim
      setup.node = report.node
      setup.skillPath = report.skillPath
      setup.skillChecked = true
      setup.notifications = await Self.notificationAccess()
      if !launchDecided {
        launchDecided = true
        if let step = progress.stepAtLaunch(setup) { presentGuide(at: step) }
      }
      await refreshViewerSettings()
    }
  }

  private var offersViewer: Bool {
    !progress.skipsOnboarding && !UserDefaults.standard.bool(forKey: AppPreferences.Key.viewerOfferDismissed)
  }

  func refreshViewerSettings() async {
    guard report != nil, offersViewer else { return }
    guard
      let settings = try? await readServerSettings(
        stimHome: StimHome.path(environment: await environment.value), connection: ServerSession.shared.statsConnection,
        cwd: NSHomeDirectory())
    else { return }
    guard offersViewer else { return }
    self.report?.viewerKeys = DesktopViewerSettings.unset(in: settings.settings)
  }

  private var home: String { report?.home ?? NSHomeDirectory() }

  @Published private(set) var installingNode = false
  @Published private(set) var nodeInstallError: String?

  /// Downloads the managed Node.js runtime, checked against nodejs.org's `SHASUMS256.txt`, then checks again.
  func installManagedNode() {
    guard !installingNode else { return }
    installingNode = true
    nodeInstallError = nil
    Task {
      let root = EngineRoot(environment: await environment.value)
      do {
        _ = try await ManagedNode.install(root)
      } catch {
        nodeInstallError = error.localizedDescription
      }
      installingNode = false
      check()
    }
  }
  var installer: PackageManager { installerChoice ?? report?.defaultInstaller ?? .npm }
  /// Installs `stim`, or updates it with the manager that owns it; nil when `stim` is installed but no package
  /// manager owns it, as a linked checkout, so there is nothing for the app to update.
  var installCLICommand: StimCommand? {
    guard let report else { return nil }
    guard report.stim != .missing else { return installer.installCommand("stim@latest", cwd: home) }
    return report.stimOwner?.installCommand("stim@latest", cwd: home)
  }
  /// The skills CLI asks which agents to install to unless `--yes` is given, and the runner has no terminal. Run
  /// from the home folder, its project scope is the user's own agent folders, such as `~/.agents/skills`, so the
  /// skill applies to every project.
  var installSkillCommand: StimCommand {
    StimCommand(["skills", "add", "appandflow/stim", "--yes"], cwd: home, program: "npx")
  }
  var xcodeCommand: StimCommand { StimCommand(["-version"], cwd: home, program: "xcodebuild") }
  var javaCommand: StimCommand { StimCommand(["-version"], cwd: home, program: "java") }

  static func doctorCommand(in folder: String) -> StimCommand { StimCommand(["doctor", "--json"], cwd: folder) }

  func openGuide() {
    guard !showsGuide else { return }
    presentGuide(at: nil)
    check()
  }

  private func presentGuide(at step: SetupStep?) {
    guideStep = setup.startStep(resuming: step)
    progress.resumed()
    showsGuide = true
  }

  /// Closes the guide for good; the Help menu and Settings reopen it.
  func finishGuide() {
    progress.finish()
    showsGuide = false
  }

  func runGuide(_ title: String, _ command: StimCommand, then: (() -> Void)? = nil) {
    guard
      let run = actions.run(
        title, steps: [command], key: Self.actionKey, present: false,
        completion: { [weak self] run in
          self?.recordCheck(command, run)
          self?.check()
          then?()
        })
    else { return }
    guideRuns[command] = run
  }

  private func recordCheck(_ command: StimCommand, _ run: ActionRun) {
    let output = run.lines.map(\.text).joined(separator: "\n")
    let succeeded = run.exitStatus == 0
    func outcome(_ passed: Bool) -> CheckOutcome { passed ? .passed : .failed }
    if command == xcodeCommand {
      setup.xcodeCheck = outcome(succeeded && MachineCheck.xcode(output) != nil)
    } else if command == javaCommand {
      setup.javaCheck = outcome(succeeded && MachineCheck.java(output) != nil)
    } else if command == projectFolder.map(Self.doctorCommand(in:)) {
      setup.projectCheck = outcome(succeeded && DoctorReport.decode(run.stdout)?.costFindings.isEmpty == true)
    }
  }

  func chooseProjectFolder() {
    let panel = NSOpenPanel()
    panel.canChooseFiles = false
    panel.canChooseDirectories = true
    panel.prompt = "Choose"
    panel.message = "Choose a React Native or Expo project"
    guard panel.runModal() == .OK, let url = panel.url else { return }
    if url.path != projectFolder { setup.projectCheck = nil }
    projectFolder = url.path
  }

  private static func notificationAccess() async -> NotificationAccess {
    guard Notifier.isAvailable else { return .unavailable }
    switch await UNUserNotificationCenter.current().notificationSettings().authorizationStatus {
    case .notDetermined: return .notDetermined
    case .denied: return .denied
    default: return .allowed
    }
  }

  func requestNotifications() {
    guard Notifier.isAvailable else { return }
    Task {
      _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
      setup.notifications = await Self.notificationAccess()
    }
  }

  func refreshNotifications() {
    Task { setup.notifications = await Self.notificationAccess() }
  }

  func openNotificationSettings() {
    let id = Bundle.main.bundleIdentifier ?? ""
    guard let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(id)") else {
      return
    }
    NSWorkspace.shared.open(url)
  }

  func installStim() {
    guard let command = installCLICommand else { return }
    run(report?.stim == .missing ? "Install stim" : "Update stim", command)
  }

  func useDesktopViewer() {
    let steps = (report?.viewerKeys ?? []).map {
      StimCommand(["settings", "set", $0, DesktopViewerSettings.value, "--scope", "machine"], cwd: NSHomeDirectory())
    }
    guard !steps.isEmpty else { return }
    actions.run("Use Stim Desktop as the device viewer", steps: steps, key: Self.actionKey) { [weak self] _ in
      self?.check()
    }
  }

  func dismissViewerOffer() {
    UserDefaults.standard.set(true, forKey: AppPreferences.Key.viewerOfferDismissed)
    report?.viewerKeys = []
  }

  func dismissPopup(_ kind: PopupKind) {
    if kind == .viewer {
      dismissViewerOffer()
    } else {
      dismissedPopups.insert(kind)
    }
  }

  var canRelaunch: Bool { Bundle.main.bundleURL.pathExtension == "app" }

  /// Starts a new instance with this one's environment, then quits.
  func relaunch() {
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.createsNewApplicationInstance = true
    configuration.environment = ProcessInfo.processInfo.environment
    NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: configuration) { _, error in
      guard error == nil else { return }
      DispatchQueue.main.async { NSApp.terminate(nil) }
    }
  }

  private func run(_ title: String, _ command: StimCommand, then: ((Int32?) -> Void)? = nil) {
    actions.run(title, steps: [command], key: Self.actionKey) { [weak self] run in
      then?(run.exitStatus)
      self?.check()
    }
  }

}
