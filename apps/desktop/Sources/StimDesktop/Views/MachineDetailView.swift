import StimKit
import SwiftUI

/// One remote machine's page in Settings > Connections: why this machine can or cannot use it, every problem and note
/// by platform with the command that fixes it, its capacity, versions and approvals, and the switches that decide
/// which work goes to it.
struct MachineDetailPage<Toggles: View>: View {
  var entry: String
  /// The title; nil shows the entry and the name its pairing reports.
  var name: String? = nil
  /// Its `remote.machineNames` name; nil when it shows the name it reports.
  var stimName: String? = nil
  var detail: MachineDetail
  var status: BuildMachineStatus?
  var pairing: PairedServers.Entry?
  var capabilities: [String]
  var working: Bool
  var progress: String?
  var canAsk: Bool
  var hosted: [HostedOnMachine]
  var builds: [LedgerBuild]
  var buildsNote: String
  var update: MachineUpdatePhase?
  var install: StimInstall?
  var ask: () -> Void
  var startUpdate: () -> Void
  var stopHosted: ([HostedOnMachine]) -> Void
  /// Nil when this stim cannot store a name.
  var rename: ((String) -> Void)? = nil
  /// Why the last change to the machine settings failed.
  var failure: String? = nil
  var remove: () -> Void
  var showsToggles: Bool
  var isActive = true
  var toggles: Toggles
  @State private var renaming = false

  private var title: String { name ?? machineName(entry, pairedName: pairing?.pairing?.name) }

  var body: some View {
    Form {
      Section { header }
      if let situation = detail.situation {
        Section("Status") { MachineSituationView(situation: situation, machine: entry) }
      }
      if let pairing, pairing.status.tone != .success {
        Section("Viewing") { viewing(pairing) }
      }
      if update != nil || install != nil {
        Section("Stim version") {
          VStack(alignment: .leading, spacing: Space.sm) {
            MachineUpdateLine(machine: entry, phase: update, install: install, update: startUpdate)
            if case .waiting(_, let sessions)? = update, sessions > 0 {
              WaitingSessions(machine: entry, sessions: sessions, hosted: hosted, stop: stopHosted)
            }
          }
        }
      }
      if detail.situation == nil {
        if detail.groups.isEmpty, detail.androidMessage == nil, status != nil, pairing?.status.tone ?? .success == .success {
          Section("Problems and Notes") {
            Text("Nothing to fix.").foregroundStyle(Palette.secondary)
          }
        }
        ForEach(detail.groups) { group in
          Section(group.platform.title) {
            ForEach(group.issues) { MachineIssueRow(issue: $0, machine: entry) }
            if group.platform == .android, let message = detail.androidMessage { androidMessage(message) }
          }
        }
        if !detail.groups.contains(where: { $0.platform == .android }), let message = detail.androidMessage {
          Section(MachinePlatform.android.title) { androidMessage(message) }
        }
      }
      if !detail.capacity.isEmpty { rows("Capacity", detail.capacity) }
      if !detail.versions.isEmpty { rows("Versions", detail.versions) }
      if !detail.approvals.isEmpty { rows("Approvals", detail.approvals) }
      MachineBuildsSection(builds: builds, note: buildsNote)
      if showsToggles { Section("Use This Machine For") { toggles } }
    }
    .navigationTitle(isActive ? title : "\(StimDesktopApp.windowTitle) Settings")
    .formStyle(.grouped)
    .scrollContentBackground(.hidden)
    .sheet(isPresented: $renaming) {
      RenameMachineSheet(
        entry: entry, name: stimName ?? "", cancel: { renaming = false },
        save: { name in
          renaming = false
          rename?(name)
        })
    }
  }

  private var header: some View {
    HStack(alignment: .center, spacing: Space.lg) {
      Image(systemName: "desktopcomputer").font(.system(size: 18)).foregroundStyle(Palette.accent)
        .frame(width: 24).accessibilityHidden(true)
      VStack(alignment: .leading, spacing: Space.xs) {
        HStack(spacing: Space.sm) {
          Text(verbatim: title).truncationMode(.middle).font(
            .stim(.headline, weight: .semibold)
          ).lineLimit(1).textSelection(.enabled)
          if let pill = detail.pill {
            Pill(pill.title, tone: pill.tone, size: .small).help(status?.readiness.reasons ?? status?.detail ?? "")
          }
        }
        if let failure {
          Text(verbatim: failure).font(.stim(.footnote)).foregroundStyle(Palette.error).textSelection(.enabled)
        }
        if let identity = status?.identityLine {
          Text(verbatim: identity).font(.stim(.footnote)).foregroundStyle(Palette.tertiary).textSelection(.enabled)
        }
        HStack(spacing: Space.xs) {
          ForEach(capabilities, id: \.self) { name in
            Pill(tone: .neutral, size: .small, outlined: true) { Text(verbatim: name) }
          }
        }
      }
      Spacer(minLength: 0)
      if working {
        if let progress { Text(verbatim: progress).font(.stim(.footnote)).foregroundStyle(Palette.secondary) }
        ProgressView().controlSize(.small)
      }
      if let status, status.state.canAsk(requested: status.requestedAt != nil) {
        Button(status.state == .notAsked ? "Ask" : "Ask Again", action: ask).disabled(working || !canAsk)
      }
      if rename != nil {
        Button("Rename\u{2026}") { renaming = true }
          .buttonStyle(.stim(.secondary))
          .fixedSize()
          .disabled(working)
          .accessibilityLabel("Rename \(entry)")
      }
      Button("Remove\u{2026}", action: remove)
        .buttonStyle(.stim(.secondary))
        .fixedSize()
        .disabled(working || (status?.state == .keyChanged && !canAsk))
        .accessibilityLabel("Remove \(entry)")
    }
    .padding(.vertical, Space.sm)
  }

  private func viewing(_ pairing: PairedServers.Entry) -> some View {
    VStack(alignment: .leading, spacing: Space.sm) {
      Text(verbatim: pairing.status.title).foregroundStyle(Color(pairing.status.tone))
      if case .refused = pairing.connection {
        if let detail = pairing.status.detail, !detail.isEmpty {
          Text(verbatim: detail).font(.stim(.footnote)).foregroundStyle(Palette.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        if let command = pairing.status.command { CopyableCommand(command: command, runsOn: entry) }
      }
    }
  }

  private func androidMessage(_ message: String) -> some View {
    HStack(spacing: Space.md) {
      if message.hasPrefix("Checking") { ProgressView().controlSize(.mini) }
      Text(verbatim: message).font(.stim(.footnote)).foregroundStyle(Palette.secondary).textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private func rows(_ title: String, _ rows: [MachineDetailRow]) -> some View {
    Section(title) {
      ForEach(rows) { row in
        LabeledContent(row.label) {
          Text(verbatim: row.value).foregroundStyle(row.tone == .normal ? Palette.text : Color(row.tone))
            .textSelection(.enabled)
        }
      }
    }
  }
}

/// A diagnosis layer or pairing state that stops this Mac using the machine: what failed, what to do, and each command
/// to run.
struct MachineSituationView: View {
  var situation: MachineSituation
  var machine: String

  var body: some View {
    VStack(alignment: .leading, spacing: Space.sm) {
      Text(verbatim: situation.title).font(.stim(.body, weight: .semibold)).foregroundStyle(Color(situation.tone))
      Text(verbatim: situation.message).font(.stim(.footnote)).foregroundStyle(Palette.secondary)
        .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
      if let remedy = situation.remedy {
        Text(verbatim: remedy).font(.stim(.footnote)).foregroundStyle(Palette.secondary)
          .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
      }
      ForEach(situation.commands, id: \.self) { CopyableCommand(command: $0, runsOn: machine) }
    }
  }
}

/// A problem or note of a machine, with its fix text and a copyable command for each command.
struct MachineIssueRow: View {
  var issue: MachineIssue
  var machine: String

  var body: some View {
    VStack(alignment: .leading, spacing: Space.sm) {
      HStack(spacing: Space.sm) {
        Image(systemName: issue.kind == .note ? "info.circle" : "exclamationmark.triangle.fill")
          .foregroundStyle(issue.kind == .note ? Palette.secondary : Palette.warning)
          .accessibilityHidden(true)
        Text(verbatim: issue.title).font(.stim(.body, weight: .semibold))
        Pill(issue.kind == .note ? "Note" : "Problem", tone: issue.kind == .note ? .neutral : .warning, size: .small)
      }
      Text(verbatim: issue.reason).font(.stim(.footnote)).foregroundStyle(Palette.secondary)
        .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
      if let fix = issue.fix {
        ForEach(Array(fix.text.enumerated()), id: \.offset) { _, line in
          Text(verbatim: line).font(.stim(.footnote)).foregroundStyle(Palette.secondary)
            .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        }
        ForEach(fix.commands, id: \.self) { CopyableCommand(command: $0, runsOn: machine) }
      }
    }
    .padding(.vertical, Space.xs)
  }
}

/// Names a `remote.machines` entry for Stim Desktop, the phone app and `stim remote list`; an empty name goes back
/// to the name the machine reports.
struct RenameMachineSheet: View {
  var entry: String
  @State var name: String
  var cancel: () -> Void
  var save: (String) -> Void

  private var trimmed: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var valid: Bool {
    trimmed.unicodeScalars.count <= MachineNames.maxLength
      && !trimmed.unicodeScalars.contains { $0.properties.generalCategory == .control }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: Space.lg) {
      Text("Rename \(machineName(entry))").font(.stim(.headline))
      TextField("Name", text: $name, prompt: Text("The name the machine reports"))
        .textFieldStyle(.roundedBorder)
        .onSubmit { if valid { save(trimmed) } }
      Text(
        trimmed.unicodeScalars.count > MachineNames.maxLength
          ? "Use \(MachineNames.maxLength) characters or fewer."
          : "Stim Desktop, the phone app and stim remote list show this name. Commands still use \(entry). Leave it empty to show the name the machine reports."
      )
      .font(.stim(.footnote)).foregroundStyle(valid ? Palette.secondary : Palette.error)
      .fixedSize(horizontal: false, vertical: true)
      HStack {
        Spacer()
        Button("Cancel", action: cancel).buttonStyle(.stim(.secondary)).keyboardShortcut(.cancelAction)
        Button("Rename") { save(trimmed) }.buttonStyle(.stim(.primary)).keyboardShortcut(.defaultAction)
          .disabled(!valid)
      }
    }
    .padding(Space.xxl)
    .frame(width: 420)
  }
}
