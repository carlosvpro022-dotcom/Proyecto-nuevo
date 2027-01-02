import XCTest
final class DedoTests: XCTestCase {
    /// Obedece ordenes del guion: `tocar x y`, `teclado`, `fuera`, `dentro`, `fin`.
    func testDedo() throws {
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        safari.activate()
        let limite = Date().addingTimeInterval(420)
        while Date() < limite {
            guard let texto = try? String(contentsOf: URL(string: "http://127.0.0.1:8088/orden")!, encoding: .utf8), !texto.isEmpty else {
                Thread.sleep(forTimeInterval: 0.2); continue
            }
            let p = texto.split(separator: " ").map(String.init)
            var dice = "hecho"
            switch p[0] {
            case "tocar":
                safari.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: Double(p[1])!, dy: Double(p[2])!)).tap()
            case "pellizco": safari.webViews.firstMatch.pinch(withScale: 2, velocity: 1)
            case "teclado":
                let t = safari.keyboards.firstMatch
                dice = t.exists ? "teclado \(t.frame)" : "sin teclado"
            case "ocultar":
                // El boton de Safari que cierra el teclado sin salir de la pagina.
                let b = safari.buttons.matching(NSPredicate(format: "label IN {'Done','Close','Hide keyboard','done'}")).firstMatch
                dice = b.exists ? "habia \(b.label)" : "sin boton: " + safari.buttons.allElementsBoundByIndex.map { $0.label }.joined(separator: ",")
                if b.exists { b.tap() }
            case "fuera": XCUIDevice.shared.press(.home)
            case "dentro": safari.activate()
            default: return
            }
            var r = URLRequest(url: URL(string: "http://127.0.0.1:8088/hecho")!)
            r.httpMethod = "POST"; r.httpBody = dice.data(using: .utf8)
            let e = expectation(description: "hecho")
            URLSession.shared.dataTask(with: r) { _, _, _ in e.fulfill() }.resume()
            wait(for: [e], timeout: 10)
        }
    }
}
