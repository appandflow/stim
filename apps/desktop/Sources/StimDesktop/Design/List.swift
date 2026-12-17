import SwiftUI

/// A titled list of rows for custom surfaces such as the inspector and the Machine page; native `Form` stays for
/// settings. `grouped` joins the rows in one card with separators; `separated` gives each row its own fill.
struct ListSection<Data: RandomAccessCollection, ID: Hashable, Header: View, Row: View>: View {
  enum Style: CaseIterable {
    case grouped
    case separated
  }

  var data: Data
  var id: KeyPath<Data.Element, ID>
  var style: Style = .grouped
  @ViewBuilder var header: Header
  @ViewBuilder var row: (Data.Element) -> Row

  var body: some View {
    VStack(alignment: .leading, spacing: Space.md) {
      header
      switch style {
      case .grouped:
        Card {
          VStack(spacing: 0) {
            ForEach(data, id: id) { element in
              if element[keyPath: id] != data.first?[keyPath: id] {
                Rectangle().fill(Palette.separator).frame(height: 1)
              }
              row(element)
            }
          }
        }
      case .separated:
        ForEach(data, id: id) { element in
          Card(radius: Radius.control, border: nil, clipsContent: false) {
            row(element)
          }
        }
      }
    }
  }
}

extension ListSection where Header == SectionLabel {
  init(
    _ title: String, _ data: Data, id: KeyPath<Data.Element, ID>, style: Style = .grouped,
    @ViewBuilder row: @escaping (Data.Element) -> Row
  ) {
    self.init(data: data, id: id, style: style, header: { SectionLabel(title: title) }, row: row)
  }
}

extension ListSection where Data.Element: Identifiable, ID == Data.Element.ID, Header == SectionLabel {
  init(_ title: String, _ data: Data, style: Style = .grouped, @ViewBuilder row: @escaping (Data.Element) -> Row) {
    self.init(title, data, id: \.id, style: style, row: row)
  }
}

extension ListSection where Header == EmptyView, Data.Element: Identifiable, ID == Data.Element.ID {
  init(_ data: Data, style: Style = .grouped, @ViewBuilder row: @escaping (Data.Element) -> Row) {
    self.init(data: data, id: \.id, style: style, header: { EmptyView() }, row: row)
  }
}

/// A list row's content with the standard insets.
struct ListRow<Content: View>: View {
  var compact = false
  @ViewBuilder var content: Content

  var body: some View {
    HStack(spacing: Space.md) { content }
      .padding(.horizontal, compact ? Space.md + Space.xxs : Space.xl)
      .padding(.vertical, compact ? Space.md : Space.md + Space.xxs)
      .frame(maxWidth: .infinity, alignment: .leading)
  }
}

struct SectionLabel: View {
  var title: String

  var body: some View {
    Text(title)
      .font(.stim(.headline))
      .foregroundStyle(Palette.text)
      .accessibilityAddTraits(.isHeader)
  }
}

struct Card<Content: View>: View {
  var radius: CGFloat = Radius.card
  var fill: Color = Palette.groupedRow
  var border: Color? = Palette.text.opacity(0.10)
  var clipsContent = true
  /// The part of the card this view draws, for a card whose rows a lazy stack builds one at a time.
  var segment: CardSegment = .whole
  @ViewBuilder var content: Content
  @Environment(\.colorSchemeContrast) private var contrast

  var body: some View {
    let shape = CardSegmentShape(radius: radius, segment: segment)
    Group {
      if clipsContent {
        content.clipShape(shape)
      } else {
        content
      }
    }
    .background {
      cut(shape.fill(fill).shadow(color: Palette.shadow.opacity(border == nil ? 0 : 0.06), radius: 3, y: 1))
    }
    .overlay {
      if let border {
        cut(
          shape.strokeBorder(contrast == .increased ? Palette.border : border, lineWidth: contrast == .increased ? 1 : 0.75))
      }
    }
  }

  @ViewBuilder private func cut(_ chrome: some View) -> some View {
    if segment == .whole {
      chrome
    } else {
      chrome.mask { segment.chromeMask }
    }
  }
}

enum CardSegment {
  case whole
  case top
  case middle
  case bottom

  init(index: Int, count: Int) {
    if count == 1 {
      self = .whole
    } else {
      self = index == 0 ? .top : index == count - 1 ? .bottom : .middle
    }
  }

  var opensTop: Bool { self == .middle || self == .bottom }
  var opensBottom: Bool { self == .top || self == .middle }

  /// Keeps the shadow outside the card's closed edges and cuts the shape at its open ones.
  fileprivate var chromeMask: some View {
    let bleed: CGFloat = 16
    return Rectangle()
      .padding(.horizontal, -bleed)
      .padding(.top, opensTop ? 0 : -bleed)
      .padding(.bottom, opensBottom ? 0 : -bleed)
  }
}

/// The card's rounded rectangle, run on past the open edges of a segment so that only its closed edges are
/// rounded.
struct CardSegmentShape: InsettableShape {
  var radius: CGFloat
  var segment: CardSegment
  var inset: CGFloat = 0

  func path(in rect: CGRect) -> Path {
    let overlap = radius + 16
    var frame = rect
    if segment.opensTop {
      frame.origin.y -= overlap
      frame.size.height += overlap
    }
    if segment.opensBottom { frame.size.height += overlap }
    return RoundedRectangle(cornerRadius: radius).inset(by: inset).path(in: frame)
  }

  func inset(by amount: CGFloat) -> CardSegmentShape {
    var shape = self
    shape.inset += amount
    return shape
  }
}
