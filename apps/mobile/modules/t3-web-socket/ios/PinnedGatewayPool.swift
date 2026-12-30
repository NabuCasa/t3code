internal import CryptoKit
internal import Foundation
internal import Network
internal import Security

// Keep TLS trust local to the gateway. Only a loopback port is exposed to the
// app's HTTP, WebSocket and media clients. No proxy or trust settings are changed.
final class PinnedGatewayPool {
  struct Failure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
  }
  typealias Completion = (Result<Int, Failure>) -> Void

  private let queue = DispatchQueue(label: "t3.gateway")
  private var listeners: [String: NWListener] = [:]
  private var waiting: [String: [Completion]] = [:]
  private var connections: [ObjectIdentifier: (NWConnection, NWConnection)] = [:]

  func open(host: String, pin: String, deviceKey: String, completion: @escaping Completion) {
    queue.async {
      guard deviceKey.range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil else {
        completion(.failure(Failure(message: "Invalid device key")))
        return
      }
      let key = host + ":" + pin + ":" + deviceKey
      if let port = self.listeners[key]?.port, self.waiting[key] == nil {
        completion(.success(Int(port.rawValue)))
        return
      }
      if self.waiting[key] != nil {
        self.waiting[key]?.append(completion)
        return
      }
      let parameters = NWParameters.tcp
      parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
      guard let listener = try? NWListener(using: parameters) else {
        completion(.failure(Failure(message: "Cannot open the local gateway listener")))
        return
      }
      self.waiting[key] = [completion]
      self.listeners[key] = listener
      listener.stateUpdateHandler = { [weak self, weak listener] state in
        guard let self, let listener, self.listeners[key] === listener else { return }
        switch state {
        case .ready:
          guard let port = listener.port else { listener.cancel(); return }
          self.waiting.removeValue(forKey: key)?.forEach { $0(.success(Int(port.rawValue))) }
        case .failed, .cancelled:
          self.listeners.removeValue(forKey: key)
          self.waiting.removeValue(forKey: key)?.forEach {
            $0(.failure(Failure(message: "Gateway listener stopped")))
          }
        default: break
        }
      }
      listener.newConnectionHandler = { [weak self] client in
        self?.connect(client, host: host, pin: pin, deviceKey: deviceKey)
      }
      listener.start(queue: self.queue)
    }
  }

  private func connect(_ client: NWConnection, host: String, pin: String, deviceKey: String) {
    let tls = NWProtocolTLS.Options()
    sec_protocol_options_set_verify_block(tls.securityProtocolOptions, { _, trust, complete in
      let reference = sec_trust_copy_ref(trust).takeRetainedValue()
      guard let chain = SecTrustCopyCertificateChain(reference) as? [SecCertificate],
            let leaf = chain.first else { complete(false); return }
      let digest = SHA256.hash(data: SecCertificateCopyData(leaf) as Data)
      complete(digest.map { String(format: "%02x", $0) }.joined() == pin)
    }, queue)
    let tcp = NWProtocolTCP.Options()
    tcp.connectionTimeout = 15
    let peer = NWConnection(host: NWEndpoint.Host(host), port: 47338,
                            using: NWParameters(tls: tls, tcp: tcp))
    let id = ObjectIdentifier(client)
    connections[id] = (client, peer)
    let stop: () -> Void = { [weak self] in
      guard let pair = self?.connections.removeValue(forKey: id) else { return }
      pair.0.cancel()
      pair.1.cancel()
    }
    peer.stateUpdateHandler = { [weak self] state in
      switch state {
      case .ready:
        guard let self, let pair = self.connections[id] else { return }
        let request = "HEAD /desktop/device HTTP/1.1\r\nHost: gateway\r\nAuthorization: Bearer " + deviceKey + "\r\n\r\n"
        pair.1.send(content: Data(request.utf8), completion: .contentProcessed { [weak self] error in
          guard error == nil else { stop(); return }
          self?.authenticate(pair.0, pair.1, Data(), stop)
        })
      case .failed, .waiting, .cancelled: stop()
      default: break
      }
    }
    client.stateUpdateHandler = { state in
      switch state {
      case .failed, .cancelled: stop()
      default: break
      }
    }
    client.start(queue: queue)
    peer.start(queue: queue)
  }

  private func authenticate(
    _ client: NWConnection, _ peer: NWConnection, _ buffer: Data, _ stop: @escaping () -> Void
  ) {
    peer.receive(minimumIncompleteLength: 1, maximumLength: 4096) { [weak self] data, _, end, error in
      guard let self, let data, !data.isEmpty, !end, error == nil,
            buffer.count + data.count <= 4096 else { stop(); return }
      let reply = buffer + data
      guard reply.suffix(4) == Data("\r\n\r\n".utf8) else {
        self.authenticate(client, peer, reply, stop)
        return
      }
      guard reply.starts(with: "HTTP/1.1 204 ".utf8) else { stop(); return }
      self.pipe(client, peer, stop)
      self.pipe(peer, client, stop)
    }
  }

  private func pipe(_ source: NWConnection, _ destination: NWConnection, _ stop: @escaping () -> Void) {
    source.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, end, error in
      guard let data, !data.isEmpty else { stop(); return }
      destination.send(content: data, completion: .contentProcessed { sendError in
        if end || error != nil || sendError != nil { stop(); return }
        self?.pipe(source, destination, stop)
      })
    }
  }

  func close() {
    queue.async {
      for listener in self.listeners.values { listener.cancel() }
      for pair in self.connections.values { pair.0.cancel(); pair.1.cancel() }
    }
  }
}
