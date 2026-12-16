import StimKit
import SwiftUI

struct DiscoverView: View {
  var replayUnavailableReason: String?
  var perform: (TipTopic) -> Void
  @State private var contentWidth: CGFloat = 1100
  @Environment(\.colorSchemeContrast) private var contrast
  @ObservedObject private var flags = FeatureFlagStore.shared

  private struct Group: Identifiable {
    var title: String
    var topics: [TipTopic]
    var id: String { title }
  }

  private var groups: [Group] {
    [
      Group(title: "Use more devices", topics: [.buildMachine, .hostedSimulators] + (flags.phoneApp ? [.phone] : [])),
      Group(title: "Other workflows", topics: [.easProfile, .macos, .windows, .linux]),
    ]
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: Space.xxxl) {
        PageHeading(title: "Discover Stim")
        tutorialBanner
        VStack(alignment: .leading, spacing: Space.md) {
          Text("Everyday workflows").font(.stim(.headline)).accessibilityAddTraits(.isHeader)
          let layout =
            contentWidth >= 640
            ? AnyLayout(HStackLayout(alignment: .top, spacing: Space.lg))
            : AnyLayout(VStackLayout(alignment: .leading, spacing: Space.lg))
          layout {
            featureCard(.logs).frame(maxWidth: .infinity)
            VStack(spacing: Space.lg) {
              featureCard(.replay)
              featureCard(.hideWorkspaces)
            }
            .frame(maxWidth: .infinity)
          }
        }
        ForEach(groups) { group in
          VStack(alignment: .leading, spacing: Space.md) {
            Text(group.title).font(.stim(.headline)).accessibilityAddTraits(.isHeader)
            LazyVGrid(
              columns: Array(
                repeating: GridItem(.flexible(), spacing: Space.lg, alignment: .top), count: contentWidth >= 640 ? 2 : 1),
              spacing: Space.lg
            ) {
              ForEach(group.topics, id: \.rawValue) { topic in
                featureCard(topic)
              }
            }
          }
        }
      }
      .frame(maxWidth: 1100, alignment: .leading)
      .onGeometryChange(for: CGFloat.self) {
        $0.size.width
      } action: {
        contentWidth = $0
      }
      .padding(.horizontal, PageInset.horizontal).padding(.vertical, Space.xxxl)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .font(.stim(.callout))
    .background(Palette.background)
    .navigationTitle("Discover Stim")
  }

  private var tutorialBanner: some View {
    Card(fill: Palette.selection, border: nil) {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: Space.xl) {
          tutorialIntroduction
          Spacer(minLength: Space.md)
          tutorialButton
        }
        VStack(alignment: .leading, spacing: Space.lg) {
          tutorialIntroduction
          tutorialButton
        }
      }
      .padding(Space.xxl)
    }
  }

  private var tutorialIntroduction: some View {
    HStack(alignment: .top, spacing: Space.lg) {
      Image(systemName: "graduationcap.fill")
        .iconFont(27)
        .foregroundStyle(Palette.onBrand)
        .frame(width: 58, height: 58)
        .background(Palette.brand.gradient, in: RoundedRectangle(cornerRadius: Radius.card))
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: Space.sm) {
        Text(TipTopic.tutorial.title).font(.stim(.headline))
        Text(TipTopic.tutorial.body).foregroundStyle(Palette.text.opacity(0.8))
          .lineSpacing(3)
      }
      .fixedSize(horizontal: false, vertical: true)
    }
  }

  private var tutorialButton: some View {
    Button(TipTopic.tutorial.actionTitle) { perform(.tutorial) }
      .buttonStyle(.stim(.primary))
      .fixedSize()
  }

  private func featureCard(_ topic: TipTopic) -> some View {
    let unavailable = topic == .replay ? replayUnavailableReason : nil
    return Card {
      VStack(alignment: .leading, spacing: Space.md) {
        HStack(spacing: Space.md) {
          Image(systemName: symbol(topic))
            .iconFont(IconSize.medium, weight: .medium)
            .foregroundStyle(Palette.secondary)
            .frame(width: 30, height: 30)
            .background(
              Palette.text.opacity(contrast == .increased ? Opacity.tint : 0.055), in: RoundedRectangle(cornerRadius: Radius.chip)
            )
            .accessibilityHidden(true)
          Text(topic.title).font(.stim(.body, weight: .semibold))
            .fixedSize(horizontal: false, vertical: true)
        }
        Text(topic.body).foregroundStyle(Palette.secondary)
          .lineSpacing(2)
          .fixedSize(horizontal: false, vertical: true)
        if let unavailable {
          Text(unavailable).font(.stim(.footnote)).foregroundStyle(Palette.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        if let prompt = TipPrompts.byTopic[topic.rawValue] {
          TutorialPromptBox(
            prompt: prompt, onCopy: {}, fill: Palette.grouped,
            contentPadding: Space.lg, contentSpacing: Space.md, textLineSpacing: 2
          )
        } else {
          Button(topic.actionTitle, systemImage: "arrow.up.right") { perform(topic) }
            .buttonStyle(.stim(.plain))
            .disabled(unavailable != nil)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(Space.xl)
    }
    .accessibilityElement(children: .contain)
  }

  private func symbol(_ topic: TipTopic) -> String {
    switch topic {
    case .tutorial: "graduationcap"
    case .logs: "text.alignleft"
    case .replay: "play.rectangle"
    case .hideWorkspaces, .statusFilter: "line.3.horizontal.decrease.circle"
    case .buildMachine: "desktopcomputer"
    case .hostedSimulators: "iphone.gen3.radiowaves.left.and.right"
    case .phone: "iphone"
    case .easProfile: "shippingbox"
    case .macos: "macwindow"
    case .windows, .linux: "desktopcomputer"
    }
  }
}
