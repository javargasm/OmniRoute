import type { AstraVideoJob } from "@omniroute/open-sse/services/astraVideo/loop.ts";
import {
  registerKeySession,
  unregisterKeySession,
} from "@omniroute/open-sse/services/sessionManager.ts";

type PublicationLease = {
  authorize(): Promise<void>;
  dispose(): Promise<void>;
};

export class AstraPublication {
  // Bound only by the SSE publisher for this admission, never from client JSON.
  onText?: AstraVideoJob["onText"];
  private lease?: PublicationLease;
  private closed = false;
  private cleanup?: Promise<void>;

  private releaseSession?: () => void;

  registerSession(keyId: string, sessionId: string) {
    if (this.closed || this.releaseSession) return false;
    registerKeySession(keyId, sessionId);
    this.releaseSession = () => unregisterKeySession(keyId, sessionId);
    return true;
  }

  retain(lease: PublicationLease) {
    if (this.closed || this.lease) return false;
    this.lease = lease;
    return true;
  }

  async authorize() {
    if (this.closed || !this.lease) return false;
    await this.lease.authorize();
    return !this.closed;
  }

  close() {
    if (!this.closed) {
      this.closed = true;
      this.onText = undefined;
      this.releaseSession?.();
      this.releaseSession = undefined;
      const lease = this.lease;
      this.lease = undefined;
      if (lease) this.cleanup = Promise.resolve().then(() => lease.dispose());
    }
    return this.cleanup;
  }
}
