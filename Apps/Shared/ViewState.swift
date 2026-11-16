import SwiftUI

// Select the property wrapper: Xcode 27's same-named macro needs a compiler plugin host.
typealias ViewState<Value> = SwiftUI.State<Value>
