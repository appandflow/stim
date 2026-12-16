import StimKit
import StimStores
import SwiftUI

struct Sidebar: View {
  @ObservedObject var store: StatusStore
  @ObservedObject var pressure: DaemonPressureMonitor
  @ObservedObject var onboarding: Onboarding
  let actions: ActionCenter
  @Binding var selection: SidebarItem?
  var openLogs: (String) -> Void
  @ObservedObject private var openRequests = OpenRequests.shared
  @ObservedObject private var pairedSessions = PairedServerSessions.shared
  @ObservedObject private var pairedState = PairedViewState.shared
  @State private var migratedHidden: [String: Bool] = [:]
  @State private var showsViewOptions = false
  @State private var expandedArchivedGroups: Set<String> = []
  @FocusState private var sidebarFocused: Bool
  @AppStorage(AppPreferences.Key.expandedProjects) private var expandedProjects = Data()
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.tutorialHint) private var tutorialHint
  let prefs = SidebarPreferences()

  var body: some View {
    let options = prefs.options
    let pages = store.sidebarList(options).compactMap { entry -> WorktreePage? in
      switch entry {
      case .workspace(let app): return WorktreePage(path: app.path, environments: [app])
      case .worktreeGroup(let page): return page
      default: return nil
      }
    }
    let rowSelection = listSelection(pages: pages)
    let visibleItems = visibleSidebarItems(options: options)
    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: Space.xxs) {
          Text(options.grouping == .project ? "PROJECTS" : "WORKSPACES")
            .font(.stim(.caption, weight: .bold))
            .tracking(0.6)
            .foregroundStyle(Palette.secondary)
            .padding(.horizontal, Space.md)
            .padding(.top, Space.md)
            .padding(.bottom, Space.xs)
          switch options.grouping {
          case .project:
            let trees = store.sidebarTrees(options)
            ForEach(trees, id: \.summary.project) { tree in
              let folders = Set(store.environments(in: tree.summary.project).map { $0.names.inCheckout ?? "" })
              let expanded = isExpanded(tree)
              let projectItem = SidebarItem.project(tree.summary.project)
              SidebarDisclosureRow(
                isExpanded: expanded,
                title: store.title(of: tree.summary.project),
                item: tree.isArchiveOnly ? nil : projectItem,
                selection: rowSelection.wrappedValue
              ) {
                if tree.isArchiveOnly {
                  Label(store.title(of: tree.summary.project), systemImage: "archivebox")
                    .font(.stim(.callout, weight: .medium))
                    .foregroundStyle(Palette.secondary)
                } else {
                  ProjectRow(store: store, summary: tree.summary, selected: selection == projectItem)
                }
              }
              .id(projectItem)
              .modifier(ProjectRowActions(store: store, summary: tree.summary, enabled: !tree.isArchiveOnly))
              .tutorialGlowInPlace(
                tutorialHint, .sidebarRow,
                workspaces: tree.isArchiveOnly || expanded.wrappedValue
                  ? [] : store.environments(in: tree.summary.project).map(\.path)
              )
              if expanded.wrappedValue {
                ForEach(tree.entries) { entry in
                  EntryRow(
                    entry: entry, subtitle: nil, showsFolder: folders.count > 1, showsGit: options.showsGitStatus,
                    selection: rowSelection.wrappedValue, indent: SidebarLayout.nestedIndent,
                    expandedArchivedGroups: $expandedArchivedGroups, openLogs: openLogs)
                }
              }
            }
            if trees.isEmpty { emptyText(options).padding(.horizontal, Space.md).padding(.vertical, Space.xs) }
          case .none:
            let entries = store.sidebarList(options)
            ForEach(entries) { entry in
              let project =
                if let project = entry.archiveProject { project } else { store.project(ofPath: entry.path) }
              EntryRow(
                entry: entry, subtitle: store.title(of: project), showsFolder: true,
                showsGit: options.showsGitStatus, selection: rowSelection.wrappedValue,
                expandedArchivedGroups: $expandedArchivedGroups, openLogs: openLogs)
            }
            if entries.isEmpty { emptyText(options).padding(.horizontal, Space.md).padding(.vertical, Space.xs) }
          }
          ForEach(pairedSessions.entries) { entry in
            PairedSidebarSection(
              entry: entry, session: pairedSessions.sessions[entry.id], status: store.paired[entry.id], options: options,
              selection: rowSelection.wrappedValue, state: pairedState)
          }
        }
        .padding(.horizontal, Space.md)
        .padding(.bottom, Space.lg)
      }
      .focusable()
      .focusEffectDisabled()
      .focused($sidebarFocused)
      .onKeyPress(.downArrow) {
        stepSelection(forward: true, selection: rowSelection, items: visibleItems, proxy: proxy)
      }
      .onKeyPress(.upArrow) {
        stepSelection(forward: false, selection: rowSelection, items: visibleItems, proxy: proxy)
      }
      .onKeyPress(.leftArrow) {
        toggleSelectedProject(expand: false, selection: rowSelection.wrappedValue, options: options)
      }
      .onKeyPress(.rightArrow) {
        toggleSelectedProject(expand: true, selection: rowSelection.wrappedValue, options: options)
      }
      .environment(\.sidebarSelect) { item in
        sidebarFocused = true
        rowSelection.wrappedValue = item
      }
      .background(Palette.sidebar)
    }
    .safeAreaInset(edge: .top, spacing: 0) {
      VStack(spacing: 0) {
        brand
        pinned
      }
      .background(Palette.sidebar)
    }
    .safeAreaInset(edge: .bottom, spacing: 0) {
      VStack(spacing: 0) {
        Button {
          selection = .discover
        } label: {
          SidebarLabel(title: "Discover", icon: "sparkles", selected: selection == .discover)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.hoverRow(outset: Space.sm, selected: selection == .discover))
        .padding(Space.lg)
        .accessibilityAddTraits(selection == .discover ? .isSelected : [])
        HiddenWorkspacesFooter(
          count: store.sidebarStatusCounts(options)[.hidden] ?? 0, showing: options.statuses.contains(.hidden)
        ) {
          var updated = options.statuses
          if updated.contains(.hidden) {
            updated.remove(.hidden)
            if updated.isEmpty { updated = StatusFilter.defaultSelection }
          } else {
            updated.insert(.hidden)
          }
          prefs.statuses = StatusFilter.encode(updated)
        }
        SidebarFooter(store: store, pressure: pressure, onboarding: onboarding, actions: actions, selection: $selection)
      }
      .background(Palette.sidebar)
    }
    .onAppear {
      forgetStaleHidden()
      migrateHidden(store.payload)
    }
    .onReceive(openRequests.$showsViewOptions) { requested in
      guard requested else { return }
      showsViewOptions = true
      openRequests.showsViewOptions = false
    }
    .onChange(of: staleHidden) { forgetStaleHidden() }
    .onChange(of: prefs.hiddenWorkspacesRaw) { migrateHidden(store.payload) }
    .onReceive(store.$payload) { migrateHidden($0) }
    .onReceive(ServerSession.shared.$client) { _ in migrateHidden(store.payload) }
    .onChange(of: store.payload == nil, initial: true) { _, missing in
      if !missing { LaunchMilestones.reach("sidebar-rows") }
    }
  }

  private func reconciledHidden() -> HiddenWorkspaces? {
    guard let payload = store.payload else { return nil }
    let current = prefs.hiddenWorkspaces
    guard !current.isEmpty else { return nil }
    let reconciled = current.reconciled(
      environments: payload.environments, unprovisioned: payload.unprovisionedWorktrees, archived: payload.archived,
      isBusy: { actions.active(for: $0) != nil })
    return reconciled == current ? nil : reconciled
  }

  private var staleHidden: HiddenWorkspaces? { reconciledHidden() }

  private func forgetStaleHidden() {
    if let reconciled = reconciledHidden() { prefs.hiddenWorkspacesRaw = HiddenWorkspaces.encode(reconciled) }
  }

  private func migrateHidden(_ payload: StatusPayload?) {
    let legacyPaths = prefs.hiddenWorkspaces.paths
    migratedHidden = migratedHidden.filter { legacyPaths.contains($0.key) }
    guard let payload, let connection = ServerSession.shared.statsConnection, connection.client.hasDesktopAuthority,
      connection.home == store.stimHome
    else { return }
    for item in prefs.hiddenWorkspaces.migrations(environments: payload.environments) {
      guard migratedHidden[item.path] != item.hidden else { continue }
      let run = prefs.setHidden(item.hidden, apps: item.apps, actions: actions, migrating: true)
      if run != nil { migratedHidden[item.path] = item.hidden }
    }
  }

  private func listSelection(pages: [WorktreePage]) -> Binding<SidebarItem?> {
    func rowTag(_ item: SidebarItem?) -> SidebarItem? {
      guard case .environment(let path) = item, let row = WorktreePage.rowPath(containing: path, in: pages)
      else { return item }
      return .environment(row)
    }
    return Binding(
      get: { rowTag(selection) },
      set: { item in
        if case .environment(let path) = item, pages.contains(where: { $0.id == path }), rowTag(selection) == item {
          return
        }
        selection = item
      })
  }

  private var pinned: some View {
    VStack(spacing: Space.xxs) {
      PinnedRow(item: .overview, selection: $selection) {
        SidebarLabel(title: "Overview", icon: "square.grid.2x2", selected: selection == .overview)
      }
      PinnedRow(item: .wall, selection: $selection) {
        SidebarLabel(title: "Active Workspaces", icon: "rectangle.stack", selected: selection == .wall)
      }
      PinnedRow(item: .machine, selection: $selection) {
        SidebarLabel(title: "Machines", icon: "internaldrive", selected: selection == .machine)
        Spacer()
        if let daemon = pressure.daemon, daemon.isRaised {
          Image(systemName: "exclamationmark.circle.fill").iconFont(IconSize.small).foregroundStyle(Palette.warning)
            .help(daemon.headline)
            .accessibilityLabel(daemon.headline)
        }
      }
      PinnedRow(item: .builds, selection: $selection) {
        SidebarLabel(title: "Builds", icon: "hammer", selected: selection == .builds)
      }
    }
    .padding(.horizontal, Space.md)
    .padding(.bottom, Space.md)
    .overlay(alignment: .bottom) { Divider().padding(.horizontal, Space.xl) }
  }

  private var brand: some View {
    HStack(spacing: Space.md) {
      StimWordmark()
      Spacer()
      ViewOptionsButton(
        projects: Array(Set(store.projectList.map(\.project) + (store.payload?.archived ?? []).map(\.sidebarProject))).sorted {
          $0.name.lowercased() < $1.name.lowercased()
        },
        counts: store.sidebarStatusCounts(prefs.options), title: store.title(of:), isPresented: $showsViewOptions)
    }
    .padding(.horizontal, Space.xl)
    .padding(.top, Space.lg)
    .padding(.bottom, Space.xl)
  }

  @ViewBuilder
  private func emptyText(_ options: SidebarOptions) -> some View {
    HStack(spacing: Space.xs) {
      if options.statuses.isEmpty {
        InlineEmpty("No status selected \u{00B7}")
        Button("Show All") { prefs.statuses = StatusFilter.encode(StatusFilter.all) }
          .buttonStyle(.hoverRow(outset: Space.xs)).foregroundStyle(Palette.primary)
      } else if options.statuses.count == 1, let status = options.statuses.first {
        InlineEmpty("No \(status.title.lowercased()) workspaces \u{00B7}")
        Button("Show All") { prefs.statuses = StatusFilter.encode(StatusFilter.all) }
          .buttonStyle(.hoverRow(outset: Space.xs)).foregroundStyle(Palette.primary)
      } else if options.differsFromDefaults(projects: store.projectList.map(\.project)) {
        InlineEmpty("Nothing matches \u{00B7}")
        Button("Reset") { prefs.reset() }.buttonStyle(.hoverRow(outset: Space.xs)).foregroundStyle(Palette.primary)
      } else {
        InlineEmpty("No workspaces")
      }
    }
    .font(.stim(.callout))
  }

  private func isExpanded(_ tree: ProjectTree) -> Binding<Bool> {
    let root = tree.summary.project.root
    let choices = (try? JSONDecoder().decode([String: Bool].self, from: expandedProjects)) ?? [:]
    return Binding(
      get: { choices[root] ?? (tree.showsOnlyArchives || tree.summary.hasActive) },
      set: { expanded in
        var updated = choices
        updated[root] = expanded
        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) {
          expandedProjects = (try? JSONEncoder().encode(updated)) ?? expandedProjects
        }
      })
  }

  private func visibleSidebarItems(options: SidebarOptions) -> [SidebarItem] {
    var items: [SidebarItem] = []
    func appendEntry(_ entry: SidebarEntry) {
      switch entry {
      case .workspace(let env): items.append(.environment(env.path))
      case .worktreeGroup(let page): items.append(.environment(page.id))
      case .worktree(let worktree): items.append(.worktree(worktree.path))
      case .archived(let archive): items.append(.archived(archive.id))
      case .archivedGroup(let archives):
        if expandedArchivedGroups.contains(entry.id) {
          items.append(contentsOf: archives.map { .archived($0.id) })
        }
      }
    }
    switch options.grouping {
    case .project:
      for tree in store.sidebarTrees(options) {
        if !tree.isArchiveOnly { items.append(.project(tree.summary.project)) }
        if isExpanded(tree).wrappedValue {
          for entry in tree.entries { appendEntry(entry) }
        }
      }
    case .none:
      for entry in store.sidebarList(options) { appendEntry(entry) }
    }
    for entry in pairedSessions.entries where !pairedState.collapsedServers.contains(entry.id) {
      let owner = ServerOwner.paired(entry.id)
      let environments = store.paired[entry.id]?.payload?.environments ?? []
      let hidden = Set(pairedState.hidden.filter { $0.owner == owner }.map(\.path))
      let trees = pairedSidebarTrees(environments: environments, options: options, hidden: hidden)
      switch options.grouping {
      case .project:
        for tree in trees {
          items.append(.pairedProject(owner, tree.summary.project))
          let key = owner.scoped(tree.summary.project.root)
          if pairedState.expandedProjects[key] ?? tree.summary.hasActive {
            for ws in tree.entries.flatMap(PairedSidebarSection.workspaces) {
              items.append(.pairedWorkspace(WorkspaceKey(owner: owner, path: ws.path)))
            }
          }
        }
      case .none:
        for tree in trees {
          for ws in tree.entries.flatMap(PairedSidebarSection.workspaces) {
            items.append(.pairedWorkspace(WorkspaceKey(owner: owner, path: ws.path)))
          }
        }
      }
    }
    return items
  }

  private func stepSelection(
    forward: Bool, selection: Binding<SidebarItem?>, items: [SidebarItem], proxy: ScrollViewProxy
  ) -> KeyPress.Result {
    guard let next = SidebarSelectionStep.next(from: selection.wrappedValue, in: items, forward: forward) else {
      return .ignored
    }
    selection.wrappedValue = next
    proxy.scrollTo(next)
    return .handled
  }

  private func toggleSelectedProject(expand: Bool, selection: SidebarItem?, options: SidebarOptions) -> KeyPress.Result {
    guard options.grouping == .project else { return .ignored }
    switch selection {
    case .project(let project):
      guard let tree = store.sidebarTrees(options).first(where: { $0.summary.project == project }) else {
        return .ignored
      }
      let binding = isExpanded(tree)
      guard binding.wrappedValue != expand else { return .ignored }
      binding.wrappedValue = expand
      return .handled
    case .pairedProject(let owner, let project):
      guard case .paired(let serverID) = owner else { return .ignored }
      let environments = store.paired[serverID]?.payload?.environments ?? []
      let hidden = Set(pairedState.hidden.filter { $0.owner == owner }.map(\.path))
      let defaultExpanded =
        pairedSidebarTrees(environments: environments, options: options, hidden: hidden)
        .first(where: { $0.summary.project == project })?.summary.hasActive ?? false
      let key = owner.scoped(project.root)
      let current = pairedState.expandedProjects[key] ?? defaultExpanded
      guard current != expand else { return .ignored }
      withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) {
        pairedState.expandedProjects[key] = expand
      }
      return .handled
    default:
      return .ignored
    }
  }
}

struct SidebarLabel: View {
  var title: String
  var icon: String
  var selected: Bool

  var body: some View {
    Label {
      Text(title)
        .font(.stim(.callout, weight: selected ? .semibold : .medium))
        .foregroundStyle(selected ? Palette.primary : Palette.text)
        .lineLimit(1)
    } icon: {
      Image(systemName: icon)
        .symbolVariant(.fill)
        .iconFont(IconSize.regular, weight: .medium)
        .foregroundStyle(Palette.primary)
        .frame(width: 24, height: 24)
        .background(Palette.primary.opacity(0.08), in: RoundedRectangle(cornerRadius: Radius.chip))
    }
  }
}

private struct PinnedRow<Content: View>: View {
  var item: SidebarItem
  @Binding var selection: SidebarItem?
  @ViewBuilder var content: Content

  var body: some View {
    Button {
      selection = item
    } label: {
      HStack(spacing: Space.md) { content }
        .padding(.horizontal, Space.lg)
        .frame(maxWidth: .infinity, minHeight: 34, alignment: .leading)
    }
    .buttonStyle(.hoverRow(selected: selection == item))
    .accessibilityAddTraits(selection == item ? .isSelected : [])
  }
}

struct ProjectRow: View {
  @ObservedObject var store: StatusStore
  var summary: ProjectSummary
  var selected: Bool

  var body: some View {
    HStack(spacing: Space.md) {
      Image(systemName: summary.hasActive ? "folder.fill" : "folder")
        .foregroundStyle(selected ? Palette.primary : Palette.secondary)
        .accessibilityHidden(true)
      Text(store.title(of: summary.project))
        .font(.stim(.callout, weight: .semibold))
        .lineLimit(1)
        .truncationMode(.middle)
      Spacer()
      if summary.live > 0 {
        Text("\(summary.live) live")
          .font(.stim(.caption, weight: .medium)).monospacedDigit()
          .foregroundStyle(Palette.success).fixedSize()
      } else if summary.settingUp > 0 {
        Text("\(summary.settingUp) new").font(.stim(.caption)).foregroundStyle(Palette.accent).fixedSize()
          .help("\(countLabel(summary.settingUp, "workspace")) warming or warmed, none active yet")
      } else {
        Text("\(summary.total)").font(.stim(.caption)).foregroundStyle(Palette.tertiary).fixedSize()
          .help("\(countLabel(summary.total, "workspace")), none active")
      }
    }
  }
}

private struct ProjectRowActions: ViewModifier {
  @ObservedObject var store: StatusStore
  var summary: ProjectSummary
  var enabled: Bool
  @EnvironmentObject private var actions: ActionCenter
  @State private var confirmingStopAll = false

  func body(content: Content) -> some View {
    if enabled {
      content
        .contextMenu {
          WorkspaceActionsMenu(
            kind: .project, path: summary.project.root, busy: false, removalAllowed: true,
            onStopAllLiveWorkspaces: { confirmingStopAll = true })
        }
        .confirmationDialog(
          "Stop Every Active Workspace in \(summary.project.name)?", isPresented: $confirmingStopAll,
          titleVisibility: .visible
        ) {
          Button("Run stim stop", role: .destructive) {
            let live = store.environments(in: summary.project).filter(\.live)
            actions.run(
              "Stop \(summary.project.name)", steps: live.map { StimCommand(["stop"], cwd: $0.path) },
              key: "project:\(summary.project.root)")
          }
        } message: {
          let remotes = store.environments(in: summary.project).flatMap { $0.remoteDevices ?? [] }
          Text("This also ends any billable \(billableRemoteSessionLabel(remotes)) sessions those workspaces hold.")
        }
    } else {
      content
    }
  }
}

struct EntryRow: View {
  let prefs = SidebarPreferences()
  var entry: SidebarEntry
  var subtitle: String?
  var showsFolder: Bool
  var showsGit: Bool
  var selection: SidebarItem?
  var indent: CGFloat = SidebarLayout.topIndent
  var expandedArchivedGroups: Binding<Set<String>>? = nil
  var openLogs: (String) -> Void
  #if DEBUG
    @Environment(\.fixtureDate) private var fixtureDate
  #else
    private var fixtureDate: Date? { nil }
  #endif

  var body: some View {
    switch entry {
    case .archived(let archive):
      TimelineView(.everyMinute) { context in
        ArchivedRow(
          archive: archive, now: fixtureDate ?? context.date, subtitle: subtitle, showsGit: showsGit,
          isHidden: prefs.hiddenWorkspaces.archives.contains(archive.id))
      }
      .sidebarRow(.archived(archive.id), selection: selection, indent: indent)
      .contextMenu {
        let isHidden = prefs.hiddenWorkspaces.archives.contains(archive.id)
        Button(isHidden ? "Unhide" : "Hide", systemImage: isHidden ? "eye" : "eye.slash") {
          prefs.setHidden(!isHidden, archives: [archive.id])
        }
      }
    case .archivedGroup(let archives):
      ArchivedGroupRow(
        groupID: entry.id, archives: archives, subtitle: subtitle, showsGit: showsGit, selection: selection,
        indent: indent, expandedGroups: expandedArchivedGroups, openLogs: openLogs, fixtureDate: fixtureDate)
    case .workspace(let env):
      WorkspaceRow(
        env: env, place: place(env.names), showsGit: showsGit, selection: selection, indent: indent, openLogs: openLogs)
    case .worktreeGroup(let page):
      SidebarWorktreeRow(
        page: page, subtitle: subtitle, showsGit: showsGit, selection: selection, indent: indent, openLogs: openLogs)
    case .worktree(let worktree):
      NoEnvironmentRow(
        worktree: worktree, place: subtitle.map { [$0] } ?? [], showsGit: showsGit, selection: selection, indent: indent)
    }
  }

  private func place(_ names: PathNames) -> [String] {
    [subtitle, showsFolder ? names.inCheckout : nil].compactMap { $0 }.filter { $0 != names.title }
  }
}

private struct ArchivedGroupRow: View {
  var groupID: String
  var archives: [ArchivedWorkspace]
  var subtitle: String?
  var showsGit: Bool
  var selection: SidebarItem?
  var indent: CGFloat
  var expandedGroups: Binding<Set<String>>?
  var openLogs: (String) -> Void
  var fixtureDate: Date?
  @State private var localExpanded = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let prefs = SidebarPreferences()

  private var isExpanded: Binding<Bool> {
    Binding(
      get: { expandedGroups?.wrappedValue.contains(groupID) ?? localExpanded },
      set: { expanded in
        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) {
          if let expandedGroups {
            if expanded { expandedGroups.wrappedValue.insert(groupID) } else { expandedGroups.wrappedValue.remove(groupID) }
          } else {
            localExpanded = expanded
          }
        }
      })
  }

  var body: some View {
    let apps = archives.map { ArchivedPage(archive: $0, now: fixtureDate ?? Date()).workspace }
    let page = WorktreePage.groups(environments: apps)[0]
    let isHidden = prefs.hiddenWorkspaces.contains(.archivedGroup(archives))
    SidebarDisclosureRow(
      isExpanded: isExpanded, title: archives.first?.title ?? page.apps.first?.names.title ?? "", item: nil,
      selection: selection, indent: indent
    ) {
      SidebarWorktreeRow(
        page: page, subtitle: subtitle, showsGit: showsGit, selection: selection,
        openLogs: openLogs, archives: archives)
    }
    .contextMenu {
      Button(isHidden ? "Unhide" : "Hide", systemImage: isHidden ? "eye" : "eye.slash") {
        prefs.setHidden(!isHidden, archives: archives.map(\.id))
      }
    }
    if isExpanded.wrappedValue {
      ForEach(archives) { archive in
        TimelineView(.everyMinute) { context in
          ArchivedRow(archive: archive, now: fixtureDate ?? context.date, showsGit: showsGit)
        }
        .sidebarRow(.archived(archive.id), selection: selection, indent: indent + SidebarLayout.archiveChildOffset)
      }
    }
  }
}

struct WorkspaceRow: View {
  var env: Workspace
  var place: [String]
  var showsGit: Bool
  var selection: SidebarItem?
  var indent: CGFloat = SidebarLayout.topIndent
  var openLogs: (String) -> Void
  @Environment(\.tutorialHint) private var tutorialHint
  let prefs = SidebarPreferences()

  var body: some View {
    let isHidden = prefs.hiddenWorkspaces.contains(.workspace(env))
    WorkspaceActions(env: env, openLogs: openLogs) { menu in
      TimelineView(.everyMinute) { _ in
        WorkspaceRowContent(env: env, now: Date(), place: place, showsGit: showsGit, openLogs: openLogs, isHidden: isHidden)
      }
      .sidebarRow(.environment(env.path), selection: selection, indent: indent)
      .tutorialGlowInPlace(tutorialHint, .sidebarRow, workspaces: [env.path])
      .contextMenu { menu }
    }
  }
}

struct WorkspaceRowContent: View {
  var env: Workspace
  var now: Date
  var place: [String]
  var showsGit: Bool
  var openLogs: ((String) -> Void)?
  var archive: ArchivedPage? = nil
  var isHidden = false
  var owner: ServerOwner = .local

  var body: some View {
    let status = archive?.rowStatus ?? env.rowStatus(now: now)
    let sessions = AgentSession.associated(agents: env.agents, endedAgents: env.endedAgents)
    let live = env.isActive
    HStack(alignment: .top, spacing: Space.md) {
      StatusDot(color: Color(status.tone), filled: live)
        .padding(.top, Space.sm - 1)
      VStack(alignment: .leading, spacing: Space.xs) {
        RowTitleLine(
          title: env.names.title, titleColor: live ? Palette.text : Palette.secondary,
          status: status.kind == .running ? nil : status.text,
          statusColor: Color(status.tone), isHidden: isHidden)
        if let archive {
          RowDetailLine(
            context: RowDetailLine.joined(
              (place + [archive.record.removedLabel(now: now), archive.sizeLabel]).map {
                Text($0).foregroundStyle(Palette.tertiary)
              }), git: nil)
          ArchiveRowFacts(page: archive, showsGit: showsGit)
        } else {
          if let session = sessions.first {
            SessionLine(session: session, others: sessions.count - 1)
          }
          if let test = env.visibleTestSummary(now: now) {
            TestSummaryLine(summary: test)
          }
          RowDetailLine(context: context(env.rowDevices(now: now)), git: showsGit ? GitChip(env.worktree) : nil)
        }
        if archive == nil {
          ForEach(groupedPlacementBadges(env.orderedDevices.compactMap { OwnedDevice(owner: owner, ref: $0).placementBadge })) {
            badge in
            PlacementBadgeView(badge: badge)
          }
        }
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(
      archive.map {
        [env.names.title, $0.statusLine, $0.sizeLabel, $0.pullRequestLabel, $0.expiryLabel]
          .compactMap { $0 }.joined(separator: ", ")
      }
        ?? env.rowLabel(now: now, folder: place.isEmpty ? nil : place.joined(separator: ", "), showsGit: showsGit)
    )
    .accessibilityActions {
      if let openLogs, archive == nil && (env.logs?.errorsSinceMarker ?? 0) > 0 {
        Button("Show Errors") { openLogs(env.path) }
      }
    }
  }

  private func context(_ devices: RowDevices) -> Text? {
    var parts: [Text] = []
    if env.pathMissing == true, !env.isActive {
      parts.append(Text("Run \(env.removalCommand) to drop it").foregroundStyle(Palette.warning))
    }
    if let names = devices.names { parts.append(Text(names).foregroundStyle(Palette.secondary)) }
    if let drivers = devices.drivers {
      parts.append(Text("\(Image(systemName: "cursorarrow.rays")) \(drivers)").foregroundStyle(Palette.primary))
    }
    if let idle = devices.idle { parts.append(Text(idle.text).foregroundStyle(Palette.tertiary)) }
    if devices.remote > 0 {
      let text = devices.remote == 1 ? "EAS session" : "\(devices.remote) EAS sessions"
      parts.append(Text(text).foregroundStyle(Palette.info))
    }
    parts += place.map { Text($0).foregroundStyle(Palette.tertiary) }
    return RowDetailLine.joined(parts)
  }
}

struct NoEnvironmentRow: View {
  var worktree: UnprovisionedWorktree
  var place: [String]
  var showsGit: Bool
  var selection: SidebarItem?
  var indent: CGFloat = SidebarLayout.topIndent
  @EnvironmentObject private var actions: ActionCenter
  @State private var removal: WorktreeRemoval?
  let prefs = SidebarPreferences()

  var body: some View {
    let names = worktree.names
    let isHidden = prefs.hiddenWorkspaces.paths.contains(worktree.path)
    let git = showsGit ? GitChip(worktree.info) : nil
    HStack(alignment: .top, spacing: Space.md) {
      StatusDot(color: Palette.tertiary, filled: false)
        .padding(.top, Space.sm - 1)
      VStack(alignment: .leading, spacing: Space.xs) {
        RowTitleLine(
          title: names.title, titleColor: Palette.secondary, status: "Not set up", statusColor: Palette.tertiary,
          isHidden: isHidden)
        RowDetailLine(
          context: RowDetailLine.joined(place.map { Text($0).foregroundStyle(Palette.tertiary) }), git: git)
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(([names.title, "Not set up", git?.label].compactMap { $0 } + place).joined(separator: ", "))
    .sidebarRow(.worktree(worktree.path), selection: selection, indent: indent)
    .contextMenu {
      WorkspaceActionsMenu(
        kind: .worktree,
        path: worktree.path,
        busy: actions.active(for: worktree.path) != nil,
        removalAllowed: worktreeRemovalAllowed(git: worktree.git),
        onWarmWorktree: {
          actions.run("Warm \(names.title)", StimCommand(["worktree", "warm"], cwd: worktree.path))
        },
        onRemoveWorktree: { resolveRemovalBranch(at: worktree.path) { removal = WorktreeRemoval(branch: $0) } },
        hidden: isHidden, canHide: actions.active(for: worktree.path) == nil,
        onToggleHidden: { prefs.setHidden(!isHidden, path: worktree.path) })
    }
    .confirmationDialog(
      "Remove This Worktree?",
      isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }),
      titleVisibility: .visible,
      presenting: removal
    ) { _ in
      Button("Run stim worktree remove", role: .destructive) {
        actions.run("Remove \(names.title)", StimCommand(["worktree", "remove"], cwd: worktree.path))
      }
    } message: { removal in
      Text(worktreeRemovalMessage(path: worktree.path, branch: removal.branch))
    }
  }
}

enum SidebarLayout {
  static let topIndent: CGFloat = Space.md
  static let nestedIndent: CGFloat = Space.xxl
  static let disclosureIndent: CGFloat = Space.xs
  static let chevronWidth: CGFloat = 16
  static let disclosureLabelOffset: CGFloat = chevronWidth + Space.xs
  static let archiveChildOffset: CGFloat = disclosureLabelOffset + Space.md
}

private struct SidebarSelectKey: EnvironmentKey {
  static let defaultValue: (@MainActor (SidebarItem) -> Void)? = nil
}

extension EnvironmentValues {
  var sidebarSelect: (@MainActor (SidebarItem) -> Void)? {
    get { self[SidebarSelectKey.self] }
    set { self[SidebarSelectKey.self] = newValue }
  }
}

struct SidebarDisclosureRow<Label: View>: View {
  @Binding var isExpanded: Bool
  var title: String
  var item: SidebarItem?
  var selection: SidebarItem?
  var indent: CGFloat = SidebarLayout.disclosureIndent
  @ViewBuilder var label: () -> Label
  @Environment(\.sidebarSelect) private var selectItem
  @State private var hovering = false

  private var selected: Bool { item != nil && item == selection }

  var body: some View {
    HStack(alignment: .top, spacing: 0) {
      Button {
        isExpanded.toggle()
      } label: {
        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
          .iconFont(IconSize.small)
          .foregroundStyle(Palette.tertiary)
          .frame(width: SidebarLayout.chevronWidth, height: 18)
          .padding(.leading, indent)
          .padding(.trailing, Space.xs)
          .padding(.vertical, Space.sm)
          .frame(maxHeight: .infinity, alignment: .top)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel(isExpanded ? "Collapse \(title)" : "Expand \(title)")

      Button {
        if let item { selectItem?(item) } else { isExpanded.toggle() }
      } label: {
        label()
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.trailing, Space.md)
          .padding(.vertical, Space.sm)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityAddTraits(selected ? .isSelected : [])
    }
    .fixedSize(horizontal: false, vertical: true)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background {
      HoverFill(hovering: hovering, selected: selected)
    }
    .contentShape(Rectangle())
    .onHover { hovering = $0 }
  }
}

extension View {
  func sidebarRow(_ item: SidebarItem, selection: SidebarItem?, indent: CGFloat = SidebarLayout.topIndent) -> some View {
    modifier(SidebarRowModifier(item: item, selection: selection, indent: indent))
  }
}

private struct SidebarRowModifier: ViewModifier {
  var item: SidebarItem
  var selection: SidebarItem?
  var indent: CGFloat
  @Environment(\.sidebarSelect) private var selectItem
  @State private var hovering = false

  private var selected: Bool { item == selection }

  func body(content: Content) -> some View {
    Button {
      selectItem?(item)
    } label: {
      content
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.leading, indent)
        .padding(.trailing, Space.md)
        .padding(.vertical, Space.sm)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .background {
      HoverFill(radius: Radius.control, hovering: hovering, selected: selected)
        .overlay(alignment: .leading) {
          if selected { Capsule().fill(Palette.primary).frame(width: 3).padding(.vertical, Space.md) }
        }
    }
    .contentShape(Rectangle())
    .onHover { hovering = $0 }
    .accessibilityAddTraits(selected ? .isSelected : [])
    .id(item)
  }
}

/// The hand-lettered "Stim" wordmark, tinted to `Palette.primary` for both appearances.
struct StimWordmark: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var wiggles = 0

  var body: some View {
    if let wordmark = BrandAssets.wordmark {
      Image(nsImage: wordmark)
        .resizable()
        .renderingMode(.template)
        .aspectRatio(contentMode: .fit)
        .frame(height: 22)
        .foregroundStyle(Palette.primary)
        .keyframeAnimator(initialValue: Wiggle(), trigger: wiggles) { content, value in
          content.rotationEffect(.degrees(value.angle)).scaleEffect(value.scale)
        } keyframes: { _ in
          KeyframeTrack(\.angle) {
            CubicKeyframe(-6, duration: 0.1)
            CubicKeyframe(5, duration: 0.1)
            CubicKeyframe(-3, duration: 0.1)
            CubicKeyframe(1.5, duration: 0.1)
            CubicKeyframe(0, duration: 0.1)
          }
          KeyframeTrack(\.scale) {
            CubicKeyframe(1.06, duration: 0.15)
            SpringKeyframe(1, duration: 0.35)
          }
        }
        .onHover { inside in
          if inside && !reduceMotion { wiggles += 1 }
        }
        .accessibilityLabel("Stim")
    }
  }

  private struct Wiggle {
    var angle = 0.0
    var scale = 1.0
  }
}

struct HiddenIndicator: View {
  var body: some View {
    Image(systemName: "eye.slash").iconFont(IconSize.small).foregroundStyle(Palette.tertiary)
      .help("Hidden").accessibilityLabel("Hidden")
  }
}

struct HiddenWorkspacesFooter: View {
  var count: Int
  var showing: Bool
  var toggle: () -> Void

  var body: some View {
    if count > 0 {
      HStack(spacing: Space.xs) {
        Text(showing ? "\(count) hidden shown" : "\(count) hidden").foregroundStyle(Palette.tertiary)
        Text("\u{00B7}").foregroundStyle(Palette.tertiary).accessibilityHidden(true)
        Button(showing ? "Hide again" : "Show", action: toggle)
          .buttonStyle(.hoverRow(outset: Space.xs)).foregroundStyle(Palette.primary)
          .accessibilityLabel(showing ? "Hide hidden workspaces again" : "Show \(count) hidden workspaces")
        Spacer(minLength: 0)
      }
      .font(.stim(.caption))
      .padding(.horizontal, Space.xl)
      .padding(.vertical, Space.sm)
      .background(Palette.sidebar)
    }
  }
}
