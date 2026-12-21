import UIKit

final class HomeViewController: UIViewController {
    private let datadogFirst: Bool

    init(datadogFirst: Bool) {
        self.datadogFirst = datadogFirst
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "O2 Coexist"
        view.backgroundColor = .systemBackground

        let order = UILabel()
        order.text = "Datadog first: \(datadogFirst)"

        let stack = UIStackView(arrangedSubviews: [
            order,
            button("Handled error") {
                OpenObserveSide.handledError()
                DatadogSide.handledError()
            },
            button("Custom action") {
                OpenObserveSide.customAction()
                DatadogSide.customAction()
            },
            button("Send log") {
                OpenObserveSide.log()
                DatadogSide.log()
            },
            button("Fetch ok") { Self.fetch("ok") },
            button("Fetch missing") { Self.fetch("missing") },
            button("Stop session") {
                OpenObserveSide.stopSession()
                DatadogSide.stopSession()
            },
            button("Go to Details") { [weak self] in
                self?.navigationController?.pushViewController(DetailsViewController(), animated: true)
            },
            button("Crash") { fatalError("coexist crash") },
        ])
        stack.axis = .vertical
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            stack.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -24),
        ])
    }

    private func button(_ title: String, action: @escaping () -> Void) -> UIButton {
        var configuration = UIButton.Configuration.filled()
        configuration.title = title
        let button = UIButton(configuration: configuration, primaryAction: UIAction { _ in action() })
        button.accessibilityLabel = title
        return button
    }

    private static func fetch(_ path: String) {
        guard let url = URL(string: "\(GeneratedConfig.datadogIntake)/app/\(path)") else { return }
        URLSession.shared.dataTask(with: url) { _, _, _ in }.resume()
    }
}

final class DetailsViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Details screen"
        view.backgroundColor = .systemBackground
    }
}
