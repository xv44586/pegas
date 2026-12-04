import { Client } from '@modelcontextprotocol/sdk/client/index.js';

export class ExternalMcpClient extends Client {
  override async close() {
    try {
      await super.close();
    } catch {
      // The SDK also closes after a failed handshake without awaiting the result.
      // The owner awaits the transport directly and retains any unconfirmed connection.
    }
  }
}
