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
  @ViewBuilder var content: Content
  @Environment(\.colorSchemeContrast) private var contrast

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: radius)
    Group {
      if clipsContent {
        content.clipShape(shape)
      } else {
        content
      }
    }
    .background {
      shape.fill(fill)
        .shadow(color: Palette.shadow.opacity(border == nil ? 0 : 0.06), radius: 3, y: 1)
    }
    .overlay {
      if let border {
        shape.strokeBorder(contrast == .increased ? Palette.border : border, lineWidth: contrast == .increased ? 1 : 0.75)
      }
    }
  }
}
