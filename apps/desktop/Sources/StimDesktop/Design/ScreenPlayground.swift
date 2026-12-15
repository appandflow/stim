#if DEBUG
  import AppKit
  import StimKit
  import StimStores
  import SwiftUI

  struct ScreenPlaygroundApp: App {
    init() {
      BrandAssets.registerFonts()
      NSApp.setActivationPolicy(.regular)
    }

    var body: some Scene {
      Window("SwiftUI Playground", id: ComponentGallery.windowID) {
        ComponentGallery().onAppear {
          if ProcessInfo.processInfo.environment["STIM_BACKGROUND_LAUNCH"] != "1" {
            NSApp.activate(ignoringOtherApps: true)
          }
        }
      }
      .defaultSize(width: 1100, height: 850)
    }
  }

  enum PlaygroundScreen: String, CaseIterable, Identifiable {
    case archivedSidebar = "Archived sidebar"
    case hiddenSidebar = "Hidden sidebar"
    case viewOptions = "View options"
    case realArchiveSidebar = "Real archive sidebar"
    case realArchiveWorkspace = "Real archive workspace"
    case realArchiveBuildSheet = "Real archive build sheet"
    case workspace = "Workspace"
    case archivedWorkspace = "Archived workspace"
    case notifications = "Notifications"
    case notificationCards = "Notification cards"
    case builds = "Builds"
    case buildSheet = "Build sheet"
    case archivedBuildSheet = "Archived build sheet"
    case simulator = "Simulator controls"
    case deviceTools = "Device tools"
    case hostedIos = "Hosted iOS"
    case hostedAndroid = "Hosted Android"
    case settings = "Settings"
    case connectionsIncoming = "Connections: using this machine"
    case connectionsOutgoing = "Connections: this machine uses"
    case connectionsMachine = "Connections: machine details"
    case addMachine = "Add remote machine"
    case approveMachine = "Approve a machine here"
    case pairPhone = "Pair a phone"
    case pairedMachines = "Paired machines"
    case sidebar = "Sidebar"
    case machineOwnership = "Machine ownership"
    case machineActions = "Machine actions"
    case viewerPermissions = "Viewer permissions"
    case discovery = "Suggestions"
    case tokens = "Design tokens"
    var id: Self { self }

    var scenarios: [PlaygroundScenario] {
      switch self {
      case .hiddenSidebar: return [.ready, .empty]
      case .archivedSidebar, .viewOptions, .archivedBuildSheet, .realArchiveSidebar, .realArchiveWorkspace,
        .realArchiveBuildSheet:
        return [.ready]
      case .workspace, .archivedWorkspace: return [.ready, .empty, .error]
      case .notifications: return [.ready, .empty, .longText, .largeData]
      case .builds: return PlaygroundScenario.allCases
      case .buildSheet: return [.ready, .loading, .error, .longText, .largeData]
      case .hostedIos, .hostedAndroid: return [.ready, .loading, .error, .empty]
      case .pairedMachines: return [.ready, .empty, .error]
      case .sidebar, .machineOwnership: return [.ready]
      case .machineActions: return [.ready, .loading, .empty, .error]
      case .simulator: return [.ready, .loading, .empty, .error]
      case .settings: return [.ready, .loading, .empty, .error, .longText]
      case .connectionsIncoming: return [.ready, .empty, .error]
      case .connectionsOutgoing, .connectionsMachine: return [.ready]
      case .tokens, .addMachine, .approveMachine, .pairPhone, .viewerPermissions, .discovery, .notificationCards, .deviceTools:
        return [.ready]
      }
    }
  }

  struct PlaygroundScreenView: View {
    var screen: PlaygroundScreen
    var scenario: PlaygroundScenario
    var fixtureDate = Date()
    @State private var fixtures: PlaygroundFixtures?
    @State private var failure: String?
    @State private var action = "All changes stay in memory."
    @State private var actions: ActionCenter?
    @State private var workspace: String? = PlaygroundFixtures.workspace
    @State private var scope = SettingScope.workspace

    var body: some View {
      VStack(spacing: 0) {
        if let fixtures, let actions {
          content(fixtures)
            .environmentObject(actions)
            .environmentObject(fixtures.checks)
            .environment(\.fixtureDate, fixtureDate)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let failure {
          EmptyState(title: "Fixture unavailable", message: failure)
        } else {
          ProgressView()
        }
        Divider()
        Text(action).font(.stim(.caption)).foregroundStyle(Palette.secondary)
          .frame(maxWidth: .infinity, alignment: .leading).padding(Space.md)
          .accessibilityIdentifier("playground.action")
      }
      .background(Palette.background)
      .onAppear {
        do {
          fixtures =
            try [.realArchiveSidebar, .realArchiveWorkspace, .realArchiveBuildSheet].contains(screen)
            ? PlaygroundFixtures.realArchive(now: fixtureDate) : PlaygroundFixtures.make(scenario, now: fixtureDate)
          actions = ActionCenter(fixtureAction: { action = "Simulated: \($0). No command was run." })
          if screen == .machineActions, scenario == .loading {
            actions = ActionCenter(
              fixtureAction: { action = "Simulated: \($0). No command was run." },
              running: [
                ActionRun(
                  title: "Stopping workspace", steps: [StimCommand(["stop"], cwd: PlaygroundFixtures.workspace)],
                  key: PlaygroundFixtures.workspace),
                ActionRun(
                  title: "Reclaiming memory", steps: [StimCommand(["gc", "--dry-run", "--json"], cwd: NSHomeDirectory())],
                  key: ActionCenter.machineKey),
              ])
          }
          if scenario == .empty { workspace = nil }
        } catch {
          failure = error.localizedDescription
        }
      }
    }

    private func workspacePage(_ fixtures: PlaygroundFixtures) -> WorkspaceDetail {
      let environment = Task { [String: String]() }
      let reader = StatsReader(environment: environment, server: { nil })
      var view = WorkspaceDetail.archived(
        fixtures.archive, environment: environment, statsReader: reader, environments: [fixtures.environment])
      view.fixtureDate = fixtureDate
      view.fixtureDetail = scenario == .empty ? nil : fixtures.archiveDetail
      view.readsServer = false
      if screen == .workspace {
        view.archive = nil
        view.env =
          ArchivedPage(archive: fixtures.archive, detail: scenario == .empty ? nil : fixtures.archiveDetail, now: fixtureDate)
          .workspace
        view.env.services = fixtures.environment.services
        view.page = WorktreePage.groups(environments: [view.env])[0]
        view.fixtureServicesRun = { _, _ in try await Task.sleep(for: .seconds(2)) }
      }
      return view
    }

    private func hiddenSidebar(_ fixtures: PlaygroundFixtures) -> some View {
      let json = """
        [{"path":"/Playground/app/.worktrees/checkout-flow","live":true,"warnings":[]},
         {"path":"/Playground/app/.worktrees/profile-edit","live":false,"warnings":[]},
         {"path":"/Playground/app/.worktrees/dark-mode","live":false,"warnings":[]}]
        """
      let environments = (try? JSONDecoder().decode([Workspace].self, from: Data(json.utf8))) ?? []
      let worktrees =
        (try? JSONDecoder().decode(
          [UnprovisionedWorktree].self,
          from: Data(#"[{"path":"/Playground/app/.worktrees/spike","branch":"spike"}]"#.utf8))) ?? []
      let archives = sidebarArchives(fixtures)
      var options = SidebarOptions()
      options.statuses = StatusFilter.all.union(scenario == .empty ? [.archived] : [.archived, .hidden])
      options.hiddenWorkspaces = HiddenWorkspaces(
        paths: ["/Playground/app/.worktrees/profile-edit", "/Playground/app/.worktrees/spike"],
        archives: [archives[0].id])
      UserDefaults.standard.set(
        HiddenWorkspaces.encode(options.hiddenWorkspaces), forKey: AppPreferences.Key.hiddenWorkspaces)
      let project: (String) -> Project = { Project(fallbackFor: $0) }
      let trees = sidebarTrees(
        environments: environments, unprovisioned: worktrees, project: project, options: options, archived: archives)
      let count = sidebarStatusCounts(
        environments: environments, unprovisioned: worktrees, project: project, options: options, archived: archives)
      return VStack(spacing: 0) {
        ScrollView {
          LazyVStack(alignment: .leading, spacing: Space.xxs) {
            ForEach(trees, id: \.summary.project) { tree in
              SidebarDisclosureRow(isExpanded: .constant(true), title: tree.summary.project.name, item: nil, selection: nil) {
                Text(tree.summary.project.name)
                  .font(.stim(.callout, weight: .medium))
                  .foregroundStyle(Palette.secondary)
              }
              ForEach(tree.entries) { entry in
                EntryRow(
                  entry: entry, subtitle: nil, showsFolder: true, showsGit: true, selection: nil,
                  indent: SidebarLayout.nestedIndent, openLogs: { _ in })
              }
            }
          }
          .padding(.horizontal, Space.md)
          .padding(.vertical, Space.md)
        }
        HiddenWorkspacesFooter(count: count[.hidden] ?? 0, showing: scenario != .empty) {}
      }.background(Palette.sidebar)
    }

    private func sidebarArchives(_ fixtures: PlaygroundFixtures) -> [ArchivedWorkspace] {
      if screen == .realArchiveSidebar { return [fixtures.archive] }
      var mobile = fixtures.archive
      mobile.projectRoot = "/Playground/stim/.worktrees/feature-search/apps/mobile"
      mobile.project = "mobile"
      mobile.worktree.repository = "/Playground/stim"
      var desktop = mobile
      desktop.id = "playground-desktop"
      desktop.projectRoot = "/Playground/stim/.worktrees/feature-search/apps/desktop"
      desktop.project = "desktop"
      var gone = mobile
      gone.id = "playground-gc"
      gone.projectRoot = "/Playground/.claude/worktrees/missing-facts/apps/mobile"
      gone.worktree.repository = nil
      gone.worktree.branch = nil
      gone.worktree.pullRequest?.state = "draft"
      gone.worktree.merged = nil
      gone.bytes.logs = 0
      gone.bytes.recordings = 0
      gone.bytes.total = gone.bytes.record
      gone.expires.logs = nil
      gone.expires.recordings = nil
      return [mobile, desktop, gone]
    }

    private func scopeTitle(_ scope: SettingScope) -> String {
      switch scope {
      case .machine: return "Machine"
      case .repo: return "Repository"
      case .workspace: return "Workspace"
      case .committed: return ".stim.json"
      }
    }

    @ViewBuilder private func content(_ fixtures: PlaygroundFixtures) -> some View {
      switch screen {
      case .archivedSidebar, .realArchiveSidebar:
        ScrollView {
          LazyVStack(alignment: .leading, spacing: Space.xxs) {
            let archives = sidebarArchives(fixtures)
            var options: SidebarOptions {
              var value = SidebarOptions()
              value.statuses = [.archived]
              return value
            }
            let trees = sidebarTrees(
              environments: [], unprovisioned: [], project: { Project(fallbackFor: $0) },
              options: options, archived: archives)
            ForEach(trees, id: \.summary.project) { tree in
              SidebarDisclosureRow(isExpanded: .constant(true), title: tree.summary.project.name, item: nil, selection: nil) {
                Text(tree.summary.project.name)
                  .font(.stim(.callout, weight: .medium))
                  .foregroundStyle(Palette.secondary)
              }
              ForEach(tree.entries) { entry in
                EntryRow(
                  entry: entry, subtitle: nil, showsFolder: true, showsGit: true, selection: nil,
                  indent: SidebarLayout.nestedIndent, openLogs: { _ in })
              }
            }
          }
          .padding(.horizontal, Space.md)
          .padding(.vertical, Space.md)
        }.background(Palette.sidebar)
      case .hiddenSidebar:
        hiddenSidebar(fixtures)
      case .viewOptions:
        ViewOptionsMenu(
          projects: [Project(root: "/Playground/app"), Project(root: "/Playground/stim")],
          counts: [.live: 1, .idle: 2, .notSetUp: 0, .archived: 3, .hidden: 3], title: { $0.name }
        )
        .frame(width: 260).padding(Space.lg)
      case .workspace, .archivedWorkspace, .realArchiveWorkspace:
        workspacePage(fixtures)
      case .notifications:
        InboxView(inbox: fixtures.inbox) { _ in action = "Selected notification logs (fixture only)." }
      case .notificationCards:
        NotificationCardsGallery()
      case .builds:
        ScrollView {
          BuildSection(
            environment: Task { [String: String]() }, env: fixtures.environment,
            openLogs: { _ in action = "Selected build logs (fixture only)." },
            openBuild: { _ in action = "Selected build details (fixture only)." }
          )
          .padding(Space.xl)
        }
      case .buildSheet:
        BuildSheet(
          environment: Task { ProcessInfo.processInfo.environment }, env: fixtures.environment,
          selection: BuildSheetSelection(workspace: fixtures.environment.path, platform: "ios"),
          openLogs: { _ in action = "Selected build logs panel (fixture only)." }, readsServer: false)
      case .archivedBuildSheet, .realArchiveBuildSheet:
        let adapted = ArchivedPage(archive: fixtures.archive, detail: fixtures.archiveDetail, now: fixtureDate)
        BuildSheet(
          environment: Task { [String: String]() }, env: adapted.workspace,
          selection: BuildSheetSelection(workspace: adapted.workspace.path, platform: "ios"),
          openLogs: { _ in action = "Selected archived build logs (fixture only)." }, archive: fixtures.archive,
          logsExpired: adapted.logsExpired, readsServer: false)
      case .hostedIos:
        HostedDeviceGallery(scenario: scenario, platform: "ios")
      case .hostedAndroid:
        HostedDeviceGallery(scenario: scenario, platform: "android")
      case .simulator:
        ScrollView {
          SimulatorOptionsView(fixture: PlaygroundSimulator(scenario: scenario))
            .padding(Space.xl)
        }
      case .deviceTools:
        ScrollView {
          HStack(alignment: .top, spacing: Space.xl) {
            EmulatorOptionsView(
              title: "Simulator Options", tools: DeviceToolsView(platform: "ios", run: playgroundDeviceTool("ios")))
            EmulatorOptionsView(tools: DeviceToolsView(platform: "android", run: playgroundDeviceTool("android")))
          }
          .padding(Space.xl)
        }
      case .settings:
        TabView(selection: $scope) {
          ForEach([SettingScope.machine, .repo, .workspace, .committed], id: \.self) { scope in
            ScopeSettingsView(
              scope: scope, model: fixtures.settings, workspace: $workspace,
              workspaces: [PlaygroundFixtures.workspace], title: { _ in "feature-search" }
            )
            .tabItem { Text(scopeTitle(scope)) }.tag(scope)
          }
        }
        .padding(Space.md)
      case .connectionsIncoming:
        ConnectionsPlayground(segment: .incoming, now: fixtureDate, scenario: scenario)
      case .connectionsOutgoing:
        ConnectionsPlayground(segment: .outgoing, now: fixtureDate)
      case .connectionsMachine:
        ConnectionsPlayground(segment: .outgoing, now: fixtureDate, details: true)
      case .discovery:
        DiscoveryPlayground()
      case .addMachine:
        AddMachinePlayground()
      case .approveMachine:
        ApproveMachinePlayground()
      case .pairPhone:
        PairPhonePlayground()
      case .pairedMachines:
        PairedMachinesPlayground(scenario: scenario, now: fixtureDate)
      case .sidebar:
        SidebarPlayground(now: fixtureDate)
      case .machineOwnership:
        MachineOwnershipPlayground(now: fixtureDate)
      case .machineActions:
        MachineActionsPlayground(scenario: scenario)
      case .viewerPermissions:
        ViewerPermissionsPlayground()
      case .tokens:
        EmptyView()
      }
    }
  }
  extension EnvironmentValues {
    @Entry var fixtureDate: Date? = nil
  }
#endif
