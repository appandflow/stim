import StimKit
import SwiftUI

struct SidebarWorktreeRow: View {
  var page: WorktreePage
  var subtitle: String?
  var showsGit: Bool
  var selection: SidebarItem?
  var openLogs: (String) -> Void
  var archives: [ArchivedWorkspace] = []
  @Environment(\.tutorialHint) private var tutorialHint
  let prefs = SidebarPreferences()
  #if DEBUG
    @Environment(\.fixtureDate) private var fixtureDate
  #else
    private var fixtureDate: Date? { nil }
  #endif

  var body: some View {
    let showLogs = { (app: Workspace) in openLogs(app.path) }
    if archives.isEmpty {
      WorktreeActions(page: page, openLogs: showLogs) { menu in
        row
          .tutorialGlowInPlace(tutorialHint, .sidebarRow, workspaces: page.apps.map(\.path))
          .sidebarTag(.environment(page.id), selection: selection)
          .contextMenu { menu }
      }
    } else {
      let isHidden = prefs.hiddenWorkspaces.contains(.archivedGroup(archives))
      row.contextMenu {
        Button(isHidden ? "Unhide" : "Hide", systemImage: isHidden ? "eye" : "eye.slash") {
          prefs.setHidden(!isHidden, archives: archives.map(\.id))
        }
      }
    }
  }

  private func summary(now: Date) -> WorktreeRowSummary {
    var summary = page.rowSummary(now: now, subtitle: subtitle, showsGit: showsGit)
    if !archives.isEmpty {
      summary.status.text = "Removed"
      summary.status.label = "Removed"
      summary.status.tone = .tertiary
      summary.agents = []
      summary.git = nil
      summary.problems = []
      summary.testSummary = nil
      summary.subtitle = "\(archives[0].removedLabel(now: now)), \(Format.fileSize(archives.reduce(0) { $0 + $1.bytes.total }))"
      for index in summary.apps.indices {
        summary.apps[index].name = (WorktreePage.project(page.apps[index]) as NSString).lastPathComponent
        summary.apps[index].platforms = []
        summary.apps[index].status = summary.status
      }
    }
    return summary
  }

  private var row: some View {
    TimelineView(.everyMinute) { tick in
      let now = fixtureDate ?? tick.date
      let summary = summary(now: now)
      HStack(alignment: .top, spacing: Space.md) {
        StatusDot(color: Color(summary.status.tone), filled: summary.active)
          .padding(.top, Space.sm - 1)
        VStack(alignment: .leading, spacing: Space.xs) {
          RowTitleLine(
            title: summary.title, titleColor: summary.active ? Palette.text : Palette.secondary,
            status: summary.status.kind == .running ? nil : summary.status.text, statusColor: Color(summary.status.tone),
            statusWeight: .semibold,
            isHidden: prefs.hiddenWorkspaces.contains(archives.isEmpty ? .worktreeGroup(page) : .archivedGroup(archives)))
          if archives.isEmpty, let session = summary.agents.first {
            SessionLine(session: session, others: summary.agents.count - 1)
          }
          AppBadges(apps: summary.apps)
          if archives.isEmpty, let test = visibleTestSummary(summary) {
            TestSummaryLine(summary: test)
          }
          if let archive = archives.first {
            let adapted = ArchivedPage(archive: archive, now: now)
            RowDetailLine(
              context: Text(
                "\(archive.removedLabel(now: now)) \u{00B7} \(Format.fileSize(archives.reduce(0) { $0 + $1.bytes.total }))"
              )
              .foregroundStyle(Palette.tertiary), git: nil)
            ArchiveRowFacts(page: adapted, showsGit: showsGit)
          } else {
            RowDetailLine(context: context(summary), git: summary.git)
            ForEach(
              groupedPlacementBadges(
                page.apps.flatMap(\.orderedDevices).compactMap {
                  OwnedDevice(owner: .local, ref: $0).placementBadge
                })
            ) { badge in
              PlacementBadgeView(badge: badge)
            }
          }
        }
      }
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(summary.label)
      .accessibilityActions {
        if archives.isEmpty, let app = page.apps.first(where: { ($0.logs?.errorsSinceMarker ?? 0) > 0 }) {
          Button("Show Errors") { openLogs(app.path) }
        }
      }
    }
  }

  private func context(_ summary: WorktreeRowSummary) -> Text? {
    var parts: [Text] = []
    if let drivers = summary.drivers {
      parts.append(Text("\(Image(systemName: "cursorarrow.rays")) \(drivers)").foregroundStyle(Palette.primary))
    }
    if summary.remote > 0 {
      let text = summary.remote == 1 ? "EAS session" : "\(summary.remote) EAS sessions"
      parts.append(Text(text).foregroundStyle(Palette.info))
    }
    if let subtitle = summary.subtitle { parts.append(Text(subtitle).foregroundStyle(Palette.tertiary)) }
    return RowDetailLine.joined(parts)
  }

  private func visibleTestSummary(_ summary: WorktreeRowSummary) -> TestRunSummary? {
    guard let test = summary.testSummary else { return nil }
    if test.run.isRunning { return test }
    let hasBuildBadge =
      summary.status.kind == .building
      || summary.apps.contains { $0.platforms.contains { $0.kind == .building || $0.kind == .failed } }
    return hasBuildBadge ? nil : test
  }
}

private struct AppBadges: View {
  var apps: [WorktreeRowSummary.App]

  var body: some View {
    let shown = apps.filter { $0.name != nil || !$0.platforms.isEmpty }
    ViewThatFits(in: .horizontal) {
      HStack(spacing: Space.lg) { groups(shown) }.fixedSize()
      VStack(alignment: .leading, spacing: Space.xs) { groups(shown) }
    }
    .font(.stim(.caption))
  }

  private func groups(_ apps: [WorktreeRowSummary.App]) -> some View {
    ForEach(apps.indices, id: \.self) { index in
      let app = apps[index]
      HStack(spacing: Space.md) {
        if let name = app.name {
          HStack(spacing: Space.xs) {
            if app.platforms.isEmpty { StatusDot(color: Color(app.status.tone), filled: app.active) }
            Text(name).foregroundStyle(Palette.secondary).lineLimit(1).truncationMode(.tail)
          }
        }
        ForEach(app.platforms, id: \.platform) { state in
          HStack(spacing: Space.xs) {
            StatusDot(color: Color(state.tone), filled: state.filled)
            Text(state.label).foregroundStyle(Palette.secondary).lineLimit(1)
          }
        }
      }
    }
  }
}
