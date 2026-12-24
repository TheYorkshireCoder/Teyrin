import { timingSafeEqual } from "node:crypto";

export interface ChatOperationIdentityV1 {
  readonly attemptId: string;
  readonly conversationId: string;
  readonly requestId: string;
  readonly runId: string;
  readonly streamId: string;
  readonly taskId: string;
}

export interface ActiveChatCancellationAuthorityV1 {
  readonly cancelCapability: string;
  readonly execution: ChatOperationIdentityV1;
  readonly senderId: number;
  readonly sessionId: string;
}

export interface ChatCancellationRequestV1 extends ChatOperationIdentityV1 {
  readonly cancelCapability: string;
}

export function authorizesChatCancellationV1(input: {
  readonly active: ActiveChatCancellationAuthorityV1;
  readonly callerSenderId: number;
  readonly currentSessionId: string;
  readonly request: ChatCancellationRequestV1;
}): boolean {
  const { active, callerSenderId, currentSessionId, request } = input;
  return (
    active.senderId === callerSenderId &&
    active.sessionId === currentSessionId &&
    sameCapability(active.cancelCapability, request.cancelCapability) &&
    active.execution.attemptId === request.attemptId &&
    active.execution.conversationId === request.conversationId &&
    active.execution.requestId === request.requestId &&
    active.execution.runId === request.runId &&
    active.execution.streamId === request.streamId &&
    active.execution.taskId === request.taskId
  );
}

function sameCapability(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return (
    leftBytes.byteLength === rightBytes.byteLength &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}
