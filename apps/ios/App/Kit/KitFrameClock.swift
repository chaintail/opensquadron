import QuartzCore
import UIKit

/// One display link for the whole app. Clients register a tick; the link runs at the display's
/// rate (120 Hz on ProMotion) while any client is registered and stops with the last one.
public final class KitFrameClock: NSObject {
    public static let shared = KitFrameClock()

    private var link: CADisplayLink?
    private var clients: [UUID: (CFTimeInterval) -> Void] = [:]

    override private init() {
        super.init()
    }

    /// Calls `tick` with the frame's target time on every frame until `remove` is called.
    public func add(_ tick: @escaping (CFTimeInterval) -> Void) -> UUID {
        let id = UUID()
        clients[id] = tick
        if link == nil {
            let l = CADisplayLink(target: self, selector: #selector(step(_:)))
            l.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
            l.add(to: .main, forMode: .common)
            link = l
        }
        return id
    }

    public func remove(_ id: UUID) {
        clients[id] = nil
        if clients.isEmpty {
            link?.invalidate()
            link = nil
        }
    }

    @objc private func step(_ link: CADisplayLink) {
        let now = link.targetTimestamp
        for tick in Array(clients.values) {
            tick(now)
        }
    }
}
