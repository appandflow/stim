import StimKit
import StimStores
import SwiftUI

extension TimelineSchedule where Self == PeriodicTimelineSchedule {
  /// Half way through each second of `build`'s elapsed time, so every view that shows it changes at the same moment.
  static func buildSeconds(_ build: Build) -> PeriodicTimelineSchedule {
    .periodic(from: build.startedDate.map { $0.addingTimeInterval(0.5) } ?? .now, by: 1)
  }
}

struct SlotWaitText: View {
  var build: Build

  var body: some View {
    TimelineView(.buildSeconds(build)) { context in
      if let text = build.waitingFor?.text(at: context.date) {
        Text(text).font(.stim(.footnote)).foregroundStyle(Palette.secondary)
          .monospacedDigit().fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}

struct PhaseBar: View {
  var steps: [PhaseStep]
  var key: String
  /// Draws the current segment as indeterminate, for a wait nothing measures.
  var indeterminate = false

  var body: some View {
    let weights = segmentWeights(steps)
    let fills = barFills(steps, key: key)
    VStack(spacing: Space.xs) {
      GeometryReader { geo in
        let sum = weights.reduce(0, +)
        let gaps = CGFloat(max(0, steps.count - 1)) * 3
        HStack(spacing: 3) {
          ForEach(Array(steps.enumerated()), id: \.offset) { i, _ in
            let width = (geo.size.width - gaps) * weights[i] / sum
            ZStack(alignment: .leading) {
              Capsule().fill(Palette.primary.opacity(Opacity.tint))
              if indeterminate && steps[i].state == .current {
                StimProgressBar(value: nil, tint: Palette.primary).controlSize(.small).clipShape(Capsule())
              } else {
                Capsule().fill(Palette.primary).frame(width: width * fills[i])
              }
            }
            .frame(width: width)
          }
        }
      }
      .frame(height: 5)
      if namesPhases(steps) {
        GeometryReader { geo in
          let sum = weights.reduce(0, +)
          let gaps = CGFloat(max(0, steps.count - 1)) * 3
          HStack(spacing: 3) {
            ForEach(Array(steps.enumerated()), id: \.offset) { i, step in
              Text(PhaseStep.name(step.phase))
                .font(.stim(.caption2, weight: step.state == .current ? .semibold : nil))
                .foregroundStyle(step.state == .current ? Palette.primary : Palette.tertiary)
                .lineLimit(1)
                .frame(width: (geo.size.width - gaps) * weights[i] / sum, alignment: .leading)
            }
          }
        }
        .frame(height: 13)
      }
    }
    .accessibilityHidden(true)
  }
}

struct PhaseChecklist: View {
  var steps: [PhaseStep]
  var cacheOutcome: String?
  var stoppedPhase: String? = nil
  var failedPhase: String? = nil

  var body: some View {
    VStack(alignment: .leading, spacing: Space.xs) {
      if !steps.contains(where: { $0.phase == "cache-lookup" }), let outcome = cacheOutcome {
        HStack(spacing: Space.sm) {
          Image(systemName: "checkmark.circle.fill").foregroundStyle(Palette.success)
            .iconFont(IconSize.small)
          Text("Cache lookup").font(.stim(.footnote)).foregroundStyle(Palette.text)
          Pill(outcome == "hit" ? "Hit" : "Miss", tone: outcome == "hit" ? .success : .warning, size: .small)
        }
      }
      ForEach(steps, id: \.phase) { step in
        HStack(spacing: Space.sm) {
          switch step.state {
          case .done:
            if step.phase == failedPhase {
              Image(systemName: "xmark.circle.fill").foregroundStyle(Palette.error)
            } else {
              Image(systemName: step.phase == stoppedPhase ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                .foregroundStyle(step.phase == stoppedPhase ? Palette.warning : Palette.success)
            }
          case .current: ProgressView().controlSize(.mini).frame(width: 12, height: 12)
          case .pending: Image(systemName: "circle").foregroundStyle(Palette.tertiary)
          }
          Text(
            step.phase == stoppedPhase
              ? "Stopped in \(PhaseStep.name(step.phase))"
              : step.phase == failedPhase ? "Failed in \(PhaseStep.name(step.phase))" : PhaseStep.name(step.phase)
          )
          .font(.stim(.footnote, weight: step.state == .current ? .semibold : nil))
          .foregroundStyle(
            step.phase == failedPhase ? Palette.error : step.state == .pending ? Palette.tertiary : Palette.text)
          if let note = step.note { Text(note).font(.stim(.caption)).foregroundStyle(Palette.tertiary) }
          if step.phase == "cache-lookup", let outcome = cacheOutcome {
            Pill(outcome == "hit" ? "Hit" : "Miss", tone: outcome == "hit" ? .success : .warning, size: .small)
          }
          Spacer(minLength: Space.sm)
          Text(timing(step)).font(.stim(.caption)).foregroundStyle(Palette.tertiary).monospacedDigit()
        }
        .iconFont(IconSize.small)
      }
    }
  }

  private func timing(_ step: PhaseStep) -> String {
    let expected = step.expectedMs.map { "~\(Format.clock(ms: $0))" }
    switch step.state {
    case .done: return step.elapsedMs.map { Format.clock(ms: $0) } ?? expected ?? ""
    case .pending: return step.elapsedMs.map { Format.clock(ms: $0) } ?? expected ?? ""
    case .current: return step.elapsedMs.map { Format.clock(ms: $0) } ?? ""
    }
  }
}

/// The workspace's "..." menu: run, reload, start and stop, logs and worktree removal, with their confirmations.
struct WorkspaceActionsButton: View {
  var env: Workspace
  var openLogs: () -> Void
  @EnvironmentObject private var actions: ActionCenter
  @State private var removal: WorktreeRemoval?
  @State private var confirmingStop = false
  let prefs = SidebarPreferences()

  var body: some View {
    let busy = actions.active(for: env.path) != nil
    let isHidden = prefs.hiddenWorkspaces.contains(.workspace(env))
    Menu {
      WorkspaceActionsMenu(
        kind: .workspace(
          metroRunning: env.metro?.running == true, platforms: env.runPlatforms,
          linkedWorktree: env.worktree != nil, devServer: env.devServer != false),
        path: env.path,
        busy: busy,
        removalAllowed: worktreeRemovalAllowed(git: env.worktree?.git),
        building: env.build?.isRunning == true,
        reloadAllowed: env.canReload,
        onShowLastOutput: actions.latest(for: env.path).map { last in { actions.presented = last } },
        onRun: { platform in actions.runApp(env, platform: platform) },
        onReload: { actions.run("Reload \(env.names.title)", steps: [StimCommand(["reload"], cwd: env.path)], present: false) },
        onStartDevServer: {
          actions.run("Start \(env.names.title)", steps: [StimCommand(["start"], cwd: env.path)], present: false)
        },
        onStopDevServer: {
          if env.remoteDevices?.isEmpty == false {
            confirmingStop = true
          } else {
            stop()
          }
        },
        onShowLogs: openLogs,
        onRemoveWorktree: { resolveRemovalBranch(at: env.path) { removal = WorktreeRemoval(branch: $0) } },
        hidden: isHidden, canHide: !busy && !env.isActive && actions.active(for: env.worktreeActionKey) == nil,
        hidePending: busy || actions.active(for: env.worktreeActionKey) != nil,
        unhideUnavailable: env.pathMissing == true && env.hidden == true
          ? "Restore the workspace folder to change shared visibility." : nil,
        onToggleHidden: { prefs.setHidden(!isHidden, apps: [env], actions: actions) })
    } label: {
      Image(systemName: "ellipsis")
    }
    .menuStyle(.button)
    .menuIndicator(.hidden)
    .buttonStyle(.borderless)
    .fixedSize()
    .help("Workspace actions")
    .accessibilityLabel("Workspace actions")
    .confirmationDialog("Stop This Workspace?", isPresented: $confirmingStop, titleVisibility: .visible) {
      Button("Run stim stop", role: .destructive) { stop() }
    } message: {
      Text("This also ends the workspace's billable \(billableRemoteSessionLabel(env.remoteDevices)) session.")
    }
    .confirmationDialog(
      "Remove This Worktree?",
      isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }),
      titleVisibility: .visible,
      presenting: removal
    ) { _ in
      Button("Run stim worktree remove", role: .destructive) {
        actions.run("Remove \(env.names.title)", StimCommand(["worktree", "remove"], cwd: env.checkoutPath ?? env.path))
      }
    } message: { removal in
      Text(worktreeRemovalMessage(path: env.checkoutPath ?? env.path, branch: removal.branch))
    }
  }

  private func stop() {
    actions.run("Stop \(env.names.title)", steps: [StimCommand(["stop"], cwd: env.path)], present: false)
  }
}

struct WorktreeActionsButton: View {
  var page: WorktreePage
  var openLogs: (Workspace) -> Void

  var body: some View {
    WorktreeActions(page: page, openLogs: openLogs) { menu in
      Menu {
        menu
      } label: {
        Image(systemName: "ellipsis")
      }
      .menuStyle(.button).menuIndicator(.hidden).buttonStyle(.borderless).fixedSize()
      .help("Worktree actions").accessibilityLabel("Worktree actions")
    }
  }
}

struct WorktreeActions<Content: View>: View {
  var page: WorktreePage
  var openLogs: (Workspace) -> Void
  var content: (WorktreeActionsMenuContent) -> Content
  @EnvironmentObject private var actions: ActionCenter
  @State private var confirmingStop = false
  @State private var stopping: Workspace?
  @State private var removal: WorktreeRemoval?

  private var liveApps: [Workspace] { page.apps.filter(\.isActive) }

  var body: some View {
    let firstApp = page.apps[0]
    content(
      WorktreeActionsMenuContent(
        page: page, openLogs: openLogs, onStop: stop, confirmingStop: $confirmingStop, stopping: $stopping,
        removal: $removal)
    )
    .confirmationDialog(
      "Stop This Workspace?", isPresented: Binding(get: { stopping != nil }, set: { if !$0 { stopping = nil } }),
      titleVisibility: .visible, presenting: stopping
    ) { app in
      Button("Run stim stop", role: .destructive) { stop(app) }
    } message: { app in
      Text("This also ends the workspace's billable \(billableRemoteSessionLabel(app.remoteDevices)) session.")
    }
    .confirmationDialog(
      "Remove This Worktree?", isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }),
      titleVisibility: .visible, presenting: removal
    ) { _ in
      Button("Run stim worktree remove", role: .destructive) {
        actions.run(
          "Remove \(firstApp.names.title)", StimCommand(["worktree", "remove"], cwd: firstApp.checkoutPath ?? firstApp.path))
      }
    } message: { removal in
      Text(worktreeRemovalMessage(path: firstApp.checkoutPath ?? firstApp.path, branch: removal.branch))
    }
    .confirmationDialog("Stop All Apps in This Worktree?", isPresented: $confirmingStop, titleVisibility: .visible) {
      Button("Run stim stop in each active app", role: .destructive) {
        let apps = liveApps
        guard !apps.isEmpty else { return }
        actions.run(
          "Stop \(page.apps[0].names.title)", steps: apps.map { StimCommand(["stop"], cwd: $0.path) },
          key: page.actionKey, present: false)
      }
    } message: {
      if page.apps.contains(where: { $0.remoteDevices?.isEmpty == false }) {
        let remotes = page.apps.flatMap { $0.remoteDevices ?? [] }
        Text("This also ends the worktree's billable \(billableRemoteSessionLabel(remotes)) sessions.")
      } else {
        Text("Stops each active app in this worktree.")
      }
    }
  }

  private func stop(_ app: Workspace) {
    actions.run("Stop \(app.names.title)", steps: [StimCommand(["stop"], cwd: app.path)], present: false)
  }

}

struct WorktreeActionsMenuContent: View {
  var page: WorktreePage
  var openLogs: (Workspace) -> Void
  var onStop: (Workspace) -> Void
  @Binding var confirmingStop: Bool
  @Binding var stopping: Workspace?
  @Binding var removal: WorktreeRemoval?
  @EnvironmentObject private var actions: ActionCenter
  let prefs = SidebarPreferences()

  var body: some View {
    let firstApp = page.apps[0]
    let isHidden = prefs.hiddenWorkspaces.contains(.worktreeGroup(page))
    let removalAllowed = worktreeRemovalAllowed(git: firstApp.worktree?.git)
    Group {
      ForEach(Array(zip(page.apps, page.appLabels)), id: \.0.path) { app, label in
        Menu(label) { appMenu(app) }
      }
      Divider()
      Button("Stop All", systemImage: "stop.circle") { confirmingStop = true }
        .disabled(
          !page.apps.contains(where: \.isActive) || actions.active(for: page.actionKey) != nil
            || page.apps.contains { actions.active(for: $0.path) != nil })
      Button(isHidden ? "Unhide" : "Hide", systemImage: isHidden ? "eye" : "eye.slash") {
        prefs.setHidden(!isHidden, apps: page.apps, actions: actions)
      }
      .disabled(
        actions.active(for: page.actionKey) != nil || page.apps.contains { actions.active(for: $0.path) != nil }
          || (!isHidden && page.apps.contains(where: \.isActive))
      )
      .help(!isHidden && page.apps.contains(where: \.isActive) ? "A workspace in use cannot be hidden." : "")
      if firstApp.worktree != nil {
        Button("Remove Worktree\u{2026}", systemImage: "trash", role: .destructive) {
          resolveRemovalBranch(at: firstApp.path) { removal = WorktreeRemoval(branch: $0) }
        }
        .disabled(
          !removalAllowed || actions.active(for: page.actionKey) != nil
            || page.apps.contains { actions.active(for: $0.path) != nil }
        )
        .help(removalAllowed ? "" : "Stim refuses to remove a worktree with uncommitted or unpushed work.")
      }
    }
  }

  private func appMenu(_ app: Workspace) -> some View {
    WorkspaceActionsMenu(
      kind: .workspace(
        metroRunning: app.metro?.running == true, platforms: app.runPlatforms, linkedWorktree: false,
        devServer: app.devServer != false),
      path: app.path, busy: actions.active(for: page.actionKey) != nil || actions.active(for: app.path) != nil,
      removalAllowed: worktreeRemovalAllowed(git: app.worktree?.git), building: app.build?.isRunning == true,
      reloadAllowed: app.canReload,
      onShowLastOutput: actions.latest(for: app.path).map { last in { actions.presented = last } },
      onRun: { actions.runApp(app, platform: $0) },
      onReload: { actions.run("Reload \(app.names.title)", steps: [StimCommand(["reload"], cwd: app.path)], present: false) },
      onStartDevServer: {
        actions.run("Start \(app.names.title)", steps: [StimCommand(["start"], cwd: app.path)], present: false)
      },
      onStopDevServer: {
        if app.remoteDevices?.isEmpty == false { stopping = app } else { onStop(app) }
      },
      onShowLogs: { openLogs(app) })
  }

}
