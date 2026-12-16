import AppKit
import StimKit
import StimStores
import SwiftUI

struct InboxView: View {
  @ObservedObject var inbox: NotificationInbox
  var openLogs: (String) -> Void
  @EnvironmentObject private var actions: ActionCenter
  @Environment(\.calendar) private var calendar
  @Environment(\.timeZone) private var timeZone
  @Environment(\.locale) private var locale
  @State private var filter = InboxFilter()
  @State private var confirmsClear = false
  @State private var visibleCount = 50
  @State private var fixing: (title: String, command: StimCommand)?

  var body: some View {
    let days = inbox.inbox.days(filter, calendar: calendar)
    let entries = days.flatMap(\.entries)
    let visibleIDs = Set(entries.prefix(visibleCount).map(\.id))
    let visibleDays = days.map { day in
      (day: day.day, entries: day.entries.filter { visibleIDs.contains($0.id) })
    }.filter { !$0.entries.isEmpty }
    let titles = inbox.inbox.displayTitles
    ScrollView {
      VStack(alignment: .leading, spacing: Space.xxl) {
        header(entries: entries)
        if days.isEmpty {
          EmptyState(
            title: filter == InboxFilter() ? "No Notifications" : "Nothing Matches",
            message: filter == InboxFilter()
              ? "Notifications from the last 7 days appear here, including those set to Silent or Off."
              : "No notification matches these filters."
          )
          .frame(maxWidth: .infinity)
          .padding(.top, Space.huge)
        }
        ForEach(visibleDays, id: \.day) { day in
          VStack(alignment: .leading, spacing: Space.md) {
            Text(dayTitle(day.day)).font(.stim(.headline))
            Card {
              VStack(spacing: 0) {
                ForEach(Array(day.entries.enumerated()), id: \.element.id) { index, entry in
                  if index > 0 { Rectangle().fill(Palette.border).frame(height: 1) }
                  InboxRow(
                    entry: entry, title: titles[entry.id] ?? entry.title, openLogs: openLogs,
                    run: { actions.run("Fix \($0)", $1) }, fix: { fixing = ($0, $1) }
                  ) { inbox.open(entry) }
                }
              }
            }
          }
        }
        if visibleCount < entries.count {
          Button("Show Older Notifications") { visibleCount += 50 }
            .buttonStyle(.stim())
            .frame(maxWidth: .infinity)
        }
      }
      .padding(.horizontal, PageInset.horizontal).padding(.vertical, Space.xxxl)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .onChange(of: filter) { _, _ in visibleCount = 50 }
    .confirmationDialog(
      "Run stim doctor --fix?", isPresented: Binding(get: { fixing != nil }, set: { if !$0 { fixing = nil } }),
      titleVisibility: .visible, presenting: fixing
    ) { fix in
      Button("Run the Fix") { actions.run("Fix \(fix.title)", fix.command) }
    } message: { fix in
      Text(
        "\(fix.command.displayLine())\n\nStop native builds in this checkout first. Doctor repairs only what its report names.")
    }
    .confirmationDialog("Clear These Notifications?", isPresented: $confirmsClear) {
      Button("Clear", role: .destructive) { inbox.clear(filter) }
    } message: {
      Text("They are removed from this Mac's notification history.")
    }
  }

  private func header(entries: [InboxEntry]) -> some View {
    let empty = entries.isEmpty
    let title = PageHeading(
      title: "Notifications",
      detail: "\(entries.filter { !$0.read }.count) unread \u{00B7} \(countLabel(entries.count, "notification"))")
    return ViewThatFits(in: .horizontal) {
      HStack(spacing: Space.md) {
        title
        Spacer()
        filters(empty: empty)
      }
      VStack(alignment: .leading, spacing: Space.lg) {
        title
        FlowLayout(spacing: Space.md) { filters(empty: empty) }
      }
    }
  }

  @ViewBuilder private func filters(empty: Bool) -> some View {
    MenuPill(
      label: "Category",
      selection: $filter.category,
      options: [MenuPillOption(value: OversightCategory?.none, title: "All Categories")]
        + OversightCategory.desktop.map {
          MenuPillOption(value: Optional($0), title: $0.label, symbol: $0.symbol)
        },
      isActive: filter.category != nil
    )
    .help("Show one category")
    MenuPill(
      label: "Workspace",
      selection: $filter.workspace,
      options: [
        MenuPillOption(value: String?.none, title: "All Workspaces"),
        MenuPillOption(value: Optional(""), title: "Machine"),
      ] + workspaceChoices.map { MenuPillOption(value: Optional($0.path), title: $0.title) },
      isActive: filter.workspace != nil
    )
    .help("Show one workspace")
    HStack(spacing: Space.md) {
      Button("Mark All Read") { inbox.markAllRead(filter) }
        .buttonStyle(.stim())
        .fixedSize()
        .disabled(!inbox.inbox.entries.contains { !$0.read && filter.matches($0) })
      Button("Clear") { confirmsClear = true }
        .buttonStyle(.stim(.destructive))
        .fixedSize()
        .disabled(empty)
    }
  }

  private var workspaceChoices: [(path: String, title: String)] {
    let listed = inbox.inbox.workspaces
    guard let selected = filter.workspace, !selected.isEmpty, !listed.contains(where: { $0.path == selected }) else {
      return listed
    }
    return listed + [(selected, URL(fileURLWithPath: selected).lastPathComponent)]
  }

  private func dayTitle(_ day: Date) -> String {
    if calendar.isDateInToday(day) { return "Today" }
    if calendar.isDateInYesterday(day) { return "Yesterday" }
    return day.formatted(
      Date.FormatStyle(locale: locale, calendar: calendar, timeZone: timeZone)
        .weekday(.wide).month(.abbreviated).day())
  }
}

private struct InboxRow: View {
  var entry: InboxEntry
  var title: String
  var openLogs: (String) -> Void
  var run: (String, StimCommand) -> Void
  var fix: (String, StimCommand) -> Void
  var open: () -> Void
  @EnvironmentObject private var actions: ActionCenter
  @Environment(\.calendar) private var calendar
  @Environment(\.timeZone) private var timeZone
  @Environment(\.locale) private var locale

  var body: some View {
    HStack(alignment: .center, spacing: Space.lg) {
      Image(systemName: entry.category.symbol)
        .iconFont(IconSize.row, weight: .semibold)
        .foregroundStyle(Color(OversightNotifier.tone(entry.category)))
        .frame(width: 34, height: 34)
        .background(Color(OversightNotifier.tone(entry.category)).opacity(0.1), in: Circle())
        .overlay(alignment: .topTrailing) {
          if !entry.read {
            Circle().fill(Palette.primary).frame(width: 8, height: 8)
              .overlay(Circle().stroke(Palette.groupedRow, lineWidth: 1.5))
          }
        }
        .help(entry.category.label)
      ViewThatFits(in: .horizontal) {
        HStack(spacing: Space.lg) {
          message.frame(idealWidth: 200, maxWidth: .infinity, alignment: .leading)
          timestamp
          actionColumn.fixedSize()
        }
        VStack(alignment: .leading, spacing: Space.sm) {
          message
          HStack {
            timestamp
            Spacer()
            actionColumn
          }
        }
      }
    }
    .padding(.horizontal, Space.xl)
    .padding(.vertical, Space.lg)
    .hoverHighlight(radius: 0)
    .onTapGesture(perform: open)
    .accessibilityElement(children: .combine)
    .accessibilityLabel(
      "\(entry.read ? "" : "Unread, ")\(entry.category.label), \(title), \(entry.body), \(detail)"
    )
    .accessibilityAddTraits(.isButton)
    .accessibilityAction(named: entry.target.actionTitle, open)
  }

  private var message: some View {
    VStack(alignment: .leading, spacing: Space.xxs) {
      HStack(alignment: .firstTextBaseline, spacing: Space.md) {
        Text(title).textStyle(.body, weight: entry.read ? nil : .semibold).lineLimit(2).layoutPriority(1)
        Text(entry.category.label).font(.stim(.caption)).foregroundStyle(Palette.secondary).lineLimit(1)
      }
      Text(entry.body).textStyle(.footnote).foregroundStyle(Palette.secondary).lineLimit(2)
      if entry.category == .attention { remedies }
    }
  }

  private var timestamp: some View {
    Text(detail).textStyle(.caption).monospacedDigit().foregroundStyle(Palette.tertiary).lineLimit(1).fixedSize()
  }

  private var command: StimCommand? { remedyCommand(entry.remedy, workspace: entry.target.path) }

  @ViewBuilder private var remedies: some View {
    let path = entry.target.path
    HStack(spacing: Space.sm) {
      if case .build = entry.target, let path {
        Button("Open Logs") { openLogs(path) }
          .accessibilityLabel("Open logs, \(title)")
          .help("Show this workspace's errors")
      }
      if case .url = entry.target, let path {
        Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)]) }
          .accessibilityLabel("Show in Finder, \(title)")
          .help("Automatic maintenance keeps this worktree. Review it, then run stim worktree remove yourself.")
      }
      if let command {
        CopyButton(
          command.shellLine, variant: .secondary, title: "Copy Command", help: command.displayLine(),
          accessibilityLabel: "Copy command, \(title)")
        if command.isRunnable && command.isFix {
          Button("Fix\u{2026}") { fix(title, command) }
            .accessibilityLabel("Fix, \(title)")
            .help(command.displayLine())
        } else if command.isRunnable {
          runButton(command)
        }
      }
    }
    .buttonStyle(.stim())
    .padding(.top, Space.xs)
  }

  @ViewBuilder private func runButton(_ command: StimCommand) -> some View {
    if let active = actions.active(for: command.cwd) {
      Button {
        actions.presented = active
      } label: {
        HStack(spacing: Space.sm) {
          ProgressView().controlSize(.small)
          Text("Running")
        }
      }
    } else {
      Button("Run") { run(title, command) }
        .accessibilityLabel("Run, \(title)")
        .help(command.displayLine())
    }
  }

  private var detail: String {
    let time = entry.date.formatted(
      Date.FormatStyle(date: .omitted, time: .shortened, locale: locale, calendar: calendar, timeZone: timeZone))
    return entry.suppressed.map { "\(time) \u{00B7} \($0.title)" } ?? time
  }

  /// Reserves a column as wide as the widest possible action label, with this row's button flush to its
  /// trailing edge, so buttons -- and the timestamps immediately before them -- line up across rows.
  private var actionColumn: some View {
    ZStack(alignment: .trailing) {
      ForEach(OversightTarget.actionTitles, id: \.self) { title in
        Text(title).textStyle(.footnote, weight: .semibold).padding(.horizontal, Space.md + Space.xxs)
          .frame(height: 24).hidden().accessibilityHidden(true)
      }
      Button(entry.target.actionTitle, action: open).buttonStyle(.stim(.plain))
    }
  }
}
