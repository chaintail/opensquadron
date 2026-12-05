import AVFoundation
import CoreImage
import CoreImage.CIFilterBuiltins
import SwiftUI
import UIKit

/// Generates crisp QR code bitmaps for receive addresses and squadron links.
public enum QRCodeGenerator {
    private static let context = CIContext()

    public static func image(for text: String, dimension: CGFloat = 240) -> UIImage? {
        guard !text.isEmpty, let data = text.data(using: .utf8) else { return nil }
        let filter = CIFilter.qrCodeGenerator()
        filter.message = data
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let extent = output.extent.integral
        guard extent.width > 0, extent.height > 0 else { return nil }
        let scale = max(1, floor(dimension / max(extent.width, extent.height)))
        let scaled = output.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        guard let cgImage = context.createCGImage(scaled, from: scaled.extent) else { return nil }
        return UIImage(cgImage: cgImage)
    }
}

/// Displays a scannable QR code on a white quiet zone with a 1 pt neutral inner outline so it reads
/// cleanly in both Light and Dark appearances.
public struct QRCodeCard: View {
    let text: String
    let label: String
    let side: CGFloat
    let testId: String?

    @Environment(\.colorScheme) private var colorScheme

    public init(text: String, label: String, side: CGFloat = 220, testId: String? = nil) {
        self.text = text
        self.label = label
        self.side = side
        self.testId = testId
    }

    public var body: some View {
        Group {
            if let uiImage = QRCodeGenerator.image(for: text, dimension: side * 2) {
                Image(uiImage: uiImage)
                    .interpolation(.none)
                    .resizable()
                    .scaledToFit()
                    .frame(width: side, height: side)
                    .padding(16)
                    .background(Color.white, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(
                                (colorScheme == .dark ? Color.white : Color.black).opacity(0.10),
                                lineWidth: 1
                            )
                    )
            } else {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(Color(.tertiarySystemFill))
                    .frame(width: side, height: side)
                    .overlay(
                        Image(systemName: "qrcode")
                            .font(.largeTitle)
                            .foregroundStyle(.secondary)
                    )
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
        .kitTestId(testId)
    }
}

/// Camera QR scanner presented as a sheet. Requests camera permission on first open and falls back
/// cleanly when no camera is available (for example in Simulator).
public struct QRScannerSheet: View {
    let title: String
    let onCode: (String) -> Void
    let onClose: () -> Void

    @State private var status: AVAuthorizationStatus = AVCaptureDevice.authorizationStatus(for: .video)

    public init(title: String = "Scan QR", onCode: @escaping (String) -> Void, onClose: @escaping () -> Void) {
        self.title = title
        self.onCode = onCode
        self.onClose = onClose
    }

    private var hasCamera: Bool {
        AVCaptureDevice.default(for: .video) != nil
    }

    public var body: some View {
        NavigationStack {
            Group {
                if !hasCamera {
                    messageView(
                        symbol: "qrcode.viewfinder",
                        heading: "Camera unavailable",
                        detail: "Paste an address or link instead."
                    )
                } else if status == .authorized {
                    QRCameraPreview(onCode: onCode)
                        .ignoresSafeArea(edges: .bottom)
                } else if status == .notDetermined {
                    ProgressView()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .task {
                            let granted = await AVCaptureDevice.requestAccess(for: .video)
                            status = granted ? .authorized : .denied
                        }
                } else {
                    messageView(
                        symbol: "camera",
                        heading: "Camera access is off",
                        detail: "Allow camera access in Settings to scan a QR code."
                    )
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", action: onClose)
                }
            }
        }
    }

    private func messageView(symbol: String, heading: String, detail: String) -> some View {
        VStack(spacing: 12) {
            Image(systemName: symbol)
                .font(.largeTitle)
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            Text(heading)
                .kitText(OSType.heading)
                .foregroundStyle(.primary)
            Text(detail)
                .kitText(OSType.body)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(.systemGroupedBackground))
    }
}

private struct QRCameraPreview: UIViewControllerRepresentable {
    let onCode: (String) -> Void

    func makeUIViewController(context: Context) -> QRScannerViewController {
        let controller = QRScannerViewController()
        controller.onCode = onCode
        return controller
    }

    func updateUIViewController(_ uiViewController: QRScannerViewController, context: Context) {
        uiViewController.onCode = onCode
    }
}

private final class QRScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onCode: ((String) -> Void)?
    private let session = AVCaptureSession()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var delivered = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input)
        else { return }
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else { return }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        if output.availableMetadataObjectTypes.contains(.qr) {
            output.metadataObjectTypes = [.qr]
        }
        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspectFill
        layer.frame = view.bounds
        view.layer.addSublayer(layer)
        previewLayer = layer
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        delivered = false
        if !session.isRunning {
            DispatchQueue.global(qos: .userInitiated).async { [session] in
                session.startRunning()
            }
        }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        if session.isRunning {
            DispatchQueue.global(qos: .userInitiated).async { [session] in
                session.stopRunning()
            }
        }
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard !delivered,
              let object = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              let value = object.stringValue,
              !value.isEmpty
        else { return }
        delivered = true
        session.stopRunning()
        onCode?(value)
    }
}
