import { payloadTrafficRecorder } from "@/lib/db/proxyTraffic";
import { meterPayloadAttempt, type PayloadDelta } from "./proxyPayloadMetering.ts";
import {
  PROXY_FETCH_SINGLE_ATTEMPT,
  type FetchWithDispatcherOptions,
} from "./proxyFetchTransportSupport.ts";

type TrafficSendOptions = FetchWithDispatcherOptions & { duplex?: string };
type Send = (input: RequestInfo | URL, options?: TrafficSendOptions) => Promise<Response>;
export type TrafficRecorderOverride = (proxy: unknown, delta: PayloadDelta) => void;

/** Wrap the raw send, not a routing/retry function. Each invocation owns its route snapshot. */
export function withPayloadTraffic(
  send: Send,
  proxy: unknown,
  override?: TrafficRecorderOverride
): Send {
  return (input, options = {}) =>
    meterTrafficSend(
      proxy,
      input,
      options,
      () => {
        if (!options[PROXY_FETCH_SINGLE_ATTEMPT]) return send(input, options);
        // Meter the original bytes, then remove the replayable body source: Undici
        // retries a byte-array POST internally on HTTP 421, even with redirect:error.
        const bytes = options.body;
        if (!(bytes instanceof Uint8Array) || options.redirect !== "error")
          throw new TypeError("Single-attempt fetch requires bytes and redirect:error");
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        });
        return send(input, { ...options, body, duplex: "half" });
      },
      override
    );
}

export function meterTrafficSend(
  proxy: unknown,
  input: unknown,
  options: { body?: unknown; signal?: AbortSignal | null },
  send: () => Promise<Response>,
  override?: TrafficRecorderOverride,
  adapt?: (response: Response) => Promise<Response>
): Promise<Response> {
  const record = override
    ? (delta: PayloadDelta) => override(proxy, delta)
    : payloadTrafficRecorder(proxy);
  return meterPayloadAttempt(send, input, options, record, adapt);
}
