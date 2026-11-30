import { AgentFeedbackKind, AgentFeedbackTrace } from "@cobyte/contracts";
import { resolveCoByteMcpToolId } from "@cobyte/shared/cobyteMcpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

// Code points, as the scrubber caps them, so a valid input stays a valid report after redaction.
const FeedbackText = Schema.String.check(Schema.isMaxCodePoints(300));

/** Turns the outline of a requested report covers at least. */
export const FEEDBACK_TRACE_TURNS = 5;

const reportFields = {
  kind: AgentFeedbackKind,
  subject: Schema.String.annotate({
    description: "CoByte tool name, `cobyte` command, or `general`.",
  }),
  expected: FeedbackText,
  actual: FeedbackText,
  workaround: FeedbackText.annotate({ description: "What you did instead, or empty." }),
  // Annotate before the default: an annotation after it never reaches the JSON schema.
  userRequested: Schema.Boolean.annotate({ description: "The user asked for this report." }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
};

export const FeedbackInput = Schema.Struct({
  ...reportFields,
  turns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .annotate({
      description: "How many recent turns, counting this one, the problem spans.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
});

export const FeedbackTrace = AgentFeedbackTrace;
export type FeedbackTrace = AgentFeedbackTrace;

const storedFields = {
  id: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  source: Schema.Literals(["mcp", "cli"]),
  sent: Schema.Boolean,
};

export const FeedbackReport = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace),
});

/** What `cobyte_feedback` answers: the report, with only the size of what its trace attached. */
export const FeedbackSubmitResult = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace.mapFields(Struct.omit(["entries"]))),
});

export const FEEDBACK_AWAITING_APPROVAL_NOTE =
  "The user sees this report in a card and chooses there whether to send it and whether to include the conversation. Nothing is sent until they do, and you will not learn their choice. Do not wait for it or send it another way. Call again only if the user asks to change it; that shows a new card.";

/** What `cobyte_feedback` answers for a requested report: shown to the user, not yet sent. */
export const FeedbackAwaitingApproval = Schema.Struct({
  status: Schema.Literal("awaiting_approval"),
  note: Schema.String,
});
export type FeedbackAwaitingApproval = typeof FeedbackAwaitingApproval.Type;

export const FEEDBACK_OFF_MESSAGE =
  "Agent feedback is off. Turn it on in CoByte under Settings > Labs, then try again.";

export class FeedbackOffError extends Schema.TaggedError<FeedbackOffError>()(
  "FeedbackOffError",
  {},
) {
  override get message() {
    return FEEDBACK_OFF_MESSAGE;
  }
}

export type FeedbackSource = "mcp" | "cli";

// Requested reports count when their card is shown, unprompted ones when stored.
export const MAX_REPORTS_PER_TURN = 3;
// Reports from no turn, such as `t3 feedback`, have no turn to count in.
export const MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR = 10;

export class FeedbackLimitError extends Schema.TaggedError<FeedbackLimitError>()(
  "FeedbackLimitError",
  { scope: Schema.Literals(["turn", "hour", "cards"]) },
) {
  override get message() {
    switch (this.scope) {
      case "turn":
        return `This turn already sent ${MAX_REPORTS_PER_TURN} agent feedback reports; nothing was sent.`;
      case "cards":
        return `This turn already showed the user ${MAX_REPORTS_PER_TURN} agent feedback reports to approve; nothing was shown.`;
      case "hour":
        return `This machine already sent ${MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR} agent feedback reports outside a turn in the last hour; nothing was sent.`;
    }
  }
}

export class FeedbackNotRequestedError extends Schema.TaggedError<FeedbackNotRequestedError>()(
  "FeedbackNotRequestedError",
  { source: Schema.Literals(["mcp", "cli"]) },
) {
  override get message() {
    return this.source === "cli"
      ? "Agent feedback is set to When I ask: ask your agent in a thread to send it, so you can approve what is sent."
      : "Agent feedback is set to When I ask: send a report only when the user asks for one.";
  }
}

export class FeedbackStorageError extends Schema.TaggedError<FeedbackStorageError>()(
  "FeedbackStorageError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not save agent feedback.";
  }
}

/** The MCP client label `cobyte feedback` signs in with, so its reports count as `cli`. */
export const FEEDBACK_CLI_CLIENT_LABEL = "cobyte feedback cli";

/** Listed `cobyte` command paths a report may name. A CLI test keeps this in step with binCli. */
export const COBYTE_CLI_COMMANDS: ReadonlyArray<string> = [
  "cobyte",
  "cobyte help",
  "cobyte serve",
  "cobyte app",
  "cobyte pair",
  "cobyte auth",
  "cobyte auth connect-device",
  "cobyte auth connect-device approve",
  "cobyte auth connect-device list",
  "cobyte auth connect-device revoke",
  "cobyte auth pairing",
  "cobyte auth pairing create",
  "cobyte auth pairing list",
  "cobyte auth pairing revoke",
  "cobyte auth session",
  "cobyte auth session issue",
  "cobyte auth session list",
  "cobyte auth session revoke",
  "cobyte environment",
  "cobyte environment link",
  "cobyte environment list",
  "cobyte environment unlink",
  "cobyte browser",
  "cobyte browser setup",
  "cobyte project",
  "cobyte project add",
  "cobyte project remove",
  "cobyte project rename",
  "cobyte thread",
  "cobyte thread list",
  "cobyte thread start",
  "cobyte thread send",
  "cobyte thread show",
  "cobyte feedback",
  "cobyte feedback list",
  "cobyte workflow",
  "cobyte workflow start",
  "cobyte workflow list",
  "cobyte workflow show",
  "cobyte workflow resume",
  "cobyte workflow cancel",
  "cobyte workflow signal",
  "cobyte workflow withdraw",
  "cobyte workflow questions",
  "cobyte workflow hooks",
  "cobyte workflow store",
  "cobyte workflow store list",
  "cobyte workflow store set",
  "cobyte workflow store delete",
  "cobyte up",
  "cobyte status",
  "cobyte service",
  "cobyte service install",
  "cobyte service restart",
  "cobyte service uninstall",
  "cobyte service status",
  "cobyte service protect",
  "cobyte update",
  "cobyte install",
  "cobyte uninstall",
  "cobyte theme",
  "cobyte theme set",
  "cobyte theme clear",
  "cobyte theme show",
  "cobyte trace",
  "cobyte trace summary",
  "cobyte doctor",
  "cobyte policy",
  "cobyte policy show",
  "cobyte policy check",
  "cobyte policy templates",
  "cobyte policy settings",
  "cobyte triage",
  "cobyte connect",
  "cobyte connect link",
  "cobyte connect login",
  "cobyte connect logout",
  "cobyte connect publish",
  "cobyte connect status",
  "cobyte connect unlink",
];

export type FeedbackInput = typeof FeedbackInput.Type;
export type FeedbackReport = typeof FeedbackReport.Type;

export const FEEDBACK_SUBJECT_MESSAGE =
  "Set subject to the exact CoByte tool name, the cobyte command, or `general`.";

// The shared resolver knows the presented tools; the prefix covers the rest, such as these.
// Codex also registers `cobyte-direct` for CoByte tools it keeps out of Code Mode.
const COBYTE_PREFIX = /^(?:mcp__cobyte(?:[-_]direct)?__|cobyte(?:[-_]direct)?[.:/])/iu;

/** The bare name of a registered CoByte tool however a provider prefixed it, else undefined. */
export const resolveCoByteToolName = (name: string, toolNames: ReadonlyArray<string>) => {
  const tool = resolveCoByteMcpToolId(name) ?? name.replace(COBYTE_PREFIX, "");
  if (toolNames.includes(tool)) return tool;
  // OpenCode 2 prefixes tools with `cobyte-<thread>_`, underscores and all: the longest name wins.
  if (!/^cobyte-/iu.test(name)) return undefined;
  return toolNames
    .filter((candidate) => name.endsWith(`_${candidate}`))
    .toSorted((a, b) => b.length - a.length)[0];
};

/** The stored subject, or undefined when the value names no CoByte tool, `cobyte` command, or `general`. */
export const resolveFeedbackSubject = (value: string, toolNames: ReadonlyArray<string>) => {
  const subject = value.trim();
  if (subject === "general" || COBYTE_CLI_COMMANDS.includes(subject)) return subject;
  return resolveCoByteToolName(subject, toolNames);
};
