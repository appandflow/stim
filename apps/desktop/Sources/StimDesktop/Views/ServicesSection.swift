import StimKit
import SwiftUI

/// The services a workspace declares on the detail canvas, each with its state, ports and a Start or Stop button.
struct ServicesSection: View {
  var services: [WorkspaceService]
  /// Nil when the server cannot start or stop services for this client; the rows then only show state.
  var run: ((ServicesAction, String?) async throws -> Void)?
  @State private var transitions: [String: ServiceTransition] = [:]
  @State private var settled: Set<String> = []
  @State private var failure: String?

  private var busy: Bool { !transitions.isEmpty }

  var body: some View {
    VStack(alignment: .leading, spacing: Space.md) {
      HStack(spacing: Space.sm) {
        SectionLabel(title: "Services")
        let runningCount = services.filter(\.running).count
        if runningCount > 0 {
          Pill(
            runningCount == services.count ? "Running" : "\(runningCount) of \(services.count) running", tone: .success,
            size: .small)
        }
        Spacer(minLength: 0)
        if run != nil, services.count > 1 {
          ForEach(servicesBulkActions(services), id: \.self) { action in
            Button(action == .start ? "Start All" : "Stop All") { perform(action, service: nil) }
              .buttonStyle(.stim(.plain))
              .disabled(busy)
          }
        }
      }
      Card(radius: Radius.card, border: Palette.border, clipsContent: false) {
        VStack(spacing: 0) {
          ForEach(Array(services.enumerated()), id: \.element.id) { index, service in
            if index > 0 { Rectangle().fill(Palette.separator).frame(height: 1) }
            ServiceRow(
              service: service, transition: transitions[service.name], canRun: run != nil, busy: busy,
              perform: { perform($0, service: service.name) })
          }
        }
      }
      if let failure {
        Text(verbatim: failure)
          .font(.stim(.caption))
          .foregroundStyle(Palette.error)
          .textSelection(.enabled)
          .lineLimit(4)
      }
    }
    .onChange(of: services) {
      for name in settled { transitions[name] = nil }
      settled.removeAll()
    }
  }

  private func perform(_ action: ServicesAction, service: String?) {
    guard let run, !busy else { return }
    let names = service.map { [$0] } ?? servicesChanged(by: action, in: services)
    for name in names { transitions[name] = action.transition }
    failure = nil
    Task {
      do {
        try await run(action, service)
        settled.formUnion(names)
        try? await Task.sleep(for: .seconds(5))
        for name in names where settled.remove(name) != nil { transitions[name] = nil }
      } catch {
        failure = error.localizedDescription
        for name in names { transitions[name] = nil }
      }
    }
  }
}

private struct ServiceRow: View {
  var service: WorkspaceService
  var transition: ServiceTransition?
  var canRun: Bool
  var busy: Bool
  var perform: (ServicesAction) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: Space.xs) {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: Space.sm) {
          summary
          Spacer(minLength: Space.sm)
          ports(compact: false)
          action
        }
        VStack(alignment: .leading, spacing: Space.xs) {
          HStack(spacing: Space.sm) {
            summary
            Spacer(minLength: Space.sm)
            action
          }
          if !service.sortedPorts.isEmpty {
            FlowLayout(spacing: Space.sm) { ports(compact: true) }
              .padding(.leading, 12 + Space.sm)
          }
        }
      }
      if let dependsOn = service.dependsOn, !dependsOn.isEmpty {
        Text("Starts after \(dependsOn.joined(separator: ", "))")
          .font(.stim(.caption))
          .foregroundStyle(Palette.tertiary)
          .padding(.leading, 12 + Space.sm)
      }
      if let teardownFailure = service.teardownFailure {
        Text(verbatim: teardownFailure)
          .font(.stim(.caption))
          .foregroundStyle(Palette.warning)
          .textSelection(.enabled)
          .lineLimit(3)
          .padding(.leading, 12 + Space.sm)
      }
    }
    .padding(.horizontal, Space.xl)
    .padding(.vertical, Space.lg)
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(service.name), \(service.statusLabel(transition: transition))")
  }

  @ViewBuilder private var summary: some View {
    indicator
    Text(service.name)
      .font(.stim(.body, weight: .semibold))
      .foregroundStyle(Palette.text)
      .lineLimit(1)
    Text(service.statusLabel(transition: transition))
      .font(.stim(.caption, weight: .medium))
      .foregroundStyle(Color(service.tone(transition: transition)))
      .lineLimit(1)
      .fixedSize()
  }

  @ViewBuilder private func ports(compact: Bool) -> some View {
    ForEach(service.sortedPorts, id: \.label) { entry in
      Pill(tone: .neutral, size: .small) {
        Text(verbatim: entry.label)
          .font(.stim(.caption2, mono: true))
          .lineLimit(1)
          .truncationMode(.tail)
          .frame(maxWidth: compact ? 140 : nil, alignment: .leading)
        Text(verbatim: ":\(entry.port)")
          .font(.stim(.caption2, mono: true))
          .fixedSize()
      }
      .help("Port \(entry.port), label \(entry.label)")
    }
  }

  @ViewBuilder private var action: some View {
    if canRun, service.running || service.startable {
      Button(service.running ? "Stop" : "Start") { perform(service.running ? .stop : .start) }
        .buttonStyle(.stim(service.running ? .plain : .secondary))
        .fixedSize()
        .disabled(busy)
    }
  }

  @ViewBuilder private var indicator: some View {
    if transition != nil {
      ProgressView().controlSize(.mini).frame(width: 12, height: 12).accessibilityHidden(true)
    } else {
      StatusDot(color: Color(service.tone(transition: nil)), filled: service.running).frame(width: 12, height: 12)
    }
  }
}
