import { MessageId, type RuntimeRequestId, type ThreadId } from "@cobyte/contracts";

const INITIAL_PREFIX = "message:delegated-task-question:";
const CATCHUP_PREFIX = "message:delegated-task-question-catchup:";

export function delegatedTaskQuestionMessageId(
  parentThreadId: ThreadId,
  requestId: RuntimeRequestId,
): MessageId {
  return MessageId.make(`${INITIAL_PREFIX}${parentThreadId}:${requestId}`);
}

export function delegatedTaskQuestionCatchupMessageId(
  parentThreadId: ThreadId,
  requestId: RuntimeRequestId,
): MessageId {
  return MessageId.make(`${CATCHUP_PREFIX}${parentThreadId}:${requestId}`);
}

export function isDelegatedTaskQuestionCatchupMessageId(messageId: MessageId): boolean {
  return messageId.startsWith(CATCHUP_PREFIX);
}

export function matchesDelegatedTaskQuestionMessageId(
  messageId: MessageId,
  parentThreadId: ThreadId,
  requestId: RuntimeRequestId,
): boolean {
  return (
    messageId === `${INITIAL_PREFIX}${parentThreadId}:${requestId}` ||
    messageId === `${CATCHUP_PREFIX}${parentThreadId}:${requestId}`
  );
}
