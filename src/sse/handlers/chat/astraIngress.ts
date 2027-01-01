import type { VideoAdmission } from "@/lib/astraVideo/admission";
import {
  releaseChatAdmissionAfterHandler,
  type ChatAdmissionLease,
} from "@/shared/middleware/chatBodyAdmission";
import { handleChat } from "../chat";
import { publishAstraVideo } from "./astraPublisher";

export function publishAdmittedVideo(
  request: Request,
  admission: VideoAdmission,
  lease: ChatAdmissionLease | null,
  dialect: "chat" | "responses",
  stream: boolean,
  correlationId: string
) {
  const { signal } = request;
  // Bind the lease to publication, including early aborts before run() starts.
  return releaseChatAdmissionAfterHandler(
    publishAstraVideo({
      dialect,
      model: admission.model,
      publication: admission.publication,
      stream,
      signal,
      correlationId,
      run: (deadline) => handleChat(request, null, null, correlationId, deadline, admission),
    }),
    lease,
    { signal }
  );
}
