import StimKit
import StimStores
import SwiftUI

struct PairedSidebarSection: View {
  var entry: PairedServers.Entry
  var session: ServerSession?
  var status: PairedStatus?
  var options: SidebarOptions
  var selection: SidebarItem?
  @ObservedObject var state: PairedViewState

  private var id: String { entry.id }
  private var owner: ServerOwner { .paired(entry.id) }
  private var name: String { session?.name ?? entry.pairing?.name ?? "" }
  private var environments: [Workspace] { status?.payload?.environments ?? [] }

  var body: some View {
    if let session {
      ObservedSession(session: session) { section }
    } else {
      section
    }
  }

  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var section: some View {
    let expanded = !state.collapsedServers.contains(id)
    return VStack(alignment: .leading, spacing: Space.xxs) {
      PairedServerHeader(
        name: name, entry: entry, active: environments.filter(\.isActive).count, expanded: expanded,
        toggle: {
          withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) {
            if expanded { state.collapsedServers.insert(id) } else { state.collapsedServers.remove(id) }
          }
        }
      )
      .padding(.horizontal, Space.md)
      .padding(.top, Space.lg)
      .padding(.bottom, Space.xs)
      if expanded {
        if let line = connectionLine {
          line
            .padding(.horizontal, Space.md)
            .padding(.vertical, Space.xs)
        }
        let trees = pairedSidebarTrees(environments: environments, options: options, hidden: hiddenPaths)
        switch options.grouping {
        case .project:
          ForEach(trees, id: \.summary.project) { tree in
            let projectExpanded = isExpanded(tree)
            let projectItem = SidebarItem.pairedProject(owner, tree.summary.project)
            SidebarDisclosureRow(
              isExpanded: projectExpanded,
              title: tree.summary.project.name,
              item: projectItem,
              selection: selection
            ) {
              PairedProjectRow(summary: tree.summary, selected: selection == projectItem)
            }
            .id(projectItem)
            if projectExpanded.wrappedValue {
              rows(tree.entries, subtitle: nil, indent: SidebarLayout.nestedIndent)
            }
          }
        case .none:
          ForEach(trees, id: \.summary.project) { tree in
            rows(tree.entries, subtitle: tree.summary.project.name, indent: SidebarLayout.topIndent)
          }
        }
        let hasVisibleRows = options.grouping == .project ? !trees.isEmpty : trees.contains { !$0.entries.isEmpty }
        if !hasVisibleRows, status?.payload != nil {
          InlineEmpty(
            LocalizedStringKey(
              PairedServerWording.sidebarEmpty(environments: environments, options: options, hidden: hiddenPaths))
          )
          .font(.stim(.callout))
          .padding(.horizontal, Space.md)
          .padding(.vertical, Space.xs)
        }
      }
    }
  }

  private var hiddenPaths: Set<String> {
    Set(state.hidden.filter { $0.owner == owner }.map(\.path))
  }

  @ViewBuilder private func rows(_ entries: [SidebarEntry], subtitle: String?, indent: CGFloat) -> some View {
    ForEach(entries.flatMap(Self.workspaces), id: \.path) { env in
      PairedWorkspaceRow(
        env: env, key: WorkspaceKey(owner: owner, path: env.path), place: subtitle.map { [$0] } ?? [],
        showsGit: options.showsGitStatus, selection: selection, indent: indent, session: session, state: state)
    }
  }

  static func workspaces(_ entry: SidebarEntry) -> [Workspace] {
    switch entry {
    case .workspace(let env): return [env]
    case .worktreeGroup(let page): return page.apps
    case .archived, .archivedGroup, .worktree: return []
    }
  }

  private var canRead: Bool {
    if case .open(let hello) = session?.state { return hello.capabilities.contains("read") }
    return entry.pairing?.capabilities.contains("read") ?? true
  }

  private var connectionLine: Text? {
    let offline = session?.offlineSince.map {
      "Offline since \($0.formatted(date: .omitted, time: .shortened))"
    }
    guard
      let line = PairedServerWording.sidebarLine(
        entry: entry, hasPayload: status?.payload != nil, delivering: status?.delivering ?? false,
        hasError: status?.error != nil, canRead: canRead, offlineLine: offline)
    else { return nil }
    return Text(line.text).font(.stim(.caption)).foregroundStyle(Color(line.tone))
  }

  private func isExpanded(_ tree: ProjectTree) -> Binding<Bool> {
    let key = owner.scoped(tree.summary.project.root)
    return Binding(
      get: { state.expandedProjects[key] ?? tree.summary.hasActive },
      set: { expanded in
        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) {
          state.expandedProjects[key] = expanded
        }
      })
  }
}

private struct PairedServerHeader: View {
  var name: String
  var entry: PairedServers.Entry
  var active: Int
  var expanded: Bool
  var toggle: () -> Void

  var body: some View {
    Button(action: toggle) {
      HStack(spacing: Space.sm) {
        StatusDot(color: Color(entry.status.tone), size: 6, label: entry.status.title)
        ViewThatFits(in: .horizontal) {
          HStack(spacing: Space.sm) {
            title
            Pill(tone: .neutral, size: .small) { Text(accessLabel) }
          }
          title
        }
        Spacer(minLength: 0)
        if !expanded, active > 0 {
          Text("\(active) active").font(.stim(.caption)).foregroundStyle(Palette.tertiary).fixedSize()
        }
        Image(systemName: expanded ? "chevron.down" : "chevron.right").iconFont(IconSize.small)
          .foregroundStyle(Palette.tertiary).accessibilityHidden(true)
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(
      Text(verbatim: [PairedServerWording.sectionTitle(name: name), entry.status.title, accessLabel].joined(separator: ", "))
    )
    .accessibilityHint(expanded ? "Collapses this machine's workspaces" : "Shows this machine's workspaces")
    .help(Text(verbatim: "Workspaces \(name) controls, as its stim-server reports them"))
  }

  private var title: some View {
    HStack(spacing: Space.xs) {
      Text(verbatim: PairedServerWording.displayName(name).uppercased()).font(.stim(.caption, weight: .bold))
        .tracking(0.6).foregroundStyle(Palette.secondary).lineLimit(1).truncationMode(.middle)
      Text(verbatim: PairedServerWording.viewingSuffix).font(.stim(.caption)).foregroundStyle(Palette.tertiary)
        .lineLimit(1).fixedSize()
    }
  }

  private var accessLabel: String {
    entry.pairing?.capabilities.contains("control") == true ? "View and Control" : "View Only"
  }
}

private struct PairedProjectRow: View {
  var summary: ProjectSummary
  var selected: Bool

  var body: some View {
    HStack(spacing: Space.md) {
      Image(systemName: "folder")
        .foregroundStyle(selected || summary.hasActive ? Palette.primary : Palette.tertiary)
        .accessibilityHidden(true)
      Text(verbatim: summary.project.name)
        .font(.stim(.callout, weight: .medium))
        .lineLimit(1)
        .truncationMode(.middle)
      Spacer()
      if summary.live == 0 {
        Text("\(summary.total)").font(.stim(.caption)).foregroundStyle(Palette.tertiary).fixedSize()
      }
    }
  }
}

private struct PairedWorkspaceRow: View {
  var env: Workspace
  var key: WorkspaceKey
  var place: [String]
  var showsGit: Bool
  var selection: SidebarItem?
  var indent: CGFloat = SidebarLayout.topIndent
  var session: ServerSession?
  @ObservedObject var state: PairedViewState
  @State private var running = false
  @State private var failure: String?
  @State private var confirmingStop = false

  var body: some View {
    let isHidden = state.hidden.contains(key)
    TimelineView(.everyMinute) { _ in
      WorkspaceRowContent(
        env: env, now: Date(), place: place, showsGit: showsGit, openLogs: nil, isHidden: isHidden, owner: key.owner)
    }
    .sidebarRow(.pairedWorkspace(key), selection: selection, indent: indent)
    .contextMenu {
      if let session {
        ForEach(PairedAccess.known, id: \.self) { action in
          let offered = session.pairedAccess?.actions.contains(action) == true
          Button(
            action == "stop" ? "Stop" : "Reload App", systemImage: action == "stop" ? "stop.circle" : "arrow.clockwise"
          ) {
            if action == "stop" { confirmingStop = true } else { run(action) }
          }
          .disabled(running || !offered)
          .help(
            offered
              ? "Runs \(action) on \(session.name)."
              : session.pairedAccess?.reason ?? "\(session.name) does not offer \(action).")
        }
        Divider()
      }
      Button(isHidden ? "Unhide" : "Hide", systemImage: isHidden ? "eye" : "eye.slash") {
        if isHidden { state.hidden.remove(key) } else { state.hidden.insert(key) }
      }
    }
    .confirmationDialog(
      Text(verbatim: "Stop \(env.names.title) on \(session?.name ?? "the paired machine")?"),
      isPresented: $confirmingStop, titleVisibility: .visible
    ) {
      Button("Stop", role: .destructive) { run("stop") }
    } message: {
      Text("This runs stim stop on the owning server, halting this workspace's dev server and devices there.")
    }
    .alert("Action Failed", isPresented: .init(get: { failure != nil }, set: { if !$0 { failure = nil } })) {
      Button("OK") { failure = nil }
    } message: {
      Text(verbatim: failure ?? "")
    }
  }

  private func run(_ action: String) {
    guard !running, let session else { return }
    running = true
    failure = nil
    Task {
      do {
        try await session.runPairedAction(action, workspace: env.path)
      } catch {
        failure = error.localizedDescription
      }
      running = false
    }
  }
}
