import type { Interaction } from "../interactions.ts";

export type PendingRequest = Pick<Interaction, "id" | "kind" | "title" | "message" | "options" | "schema" | "mode">;
export type AnswerFlags = { option: string } | { text: string };
interface AnswerChoice { label: string; flags: AnswerFlags; kind?: string }

const decline: AnswerChoice = { label: "Decline", flags: { option: "decline" }, kind: "reject_once" };
const accept: AnswerChoice = { label: "Accept", flags: { option: "accept" }, kind: "allow_once" };

export const requestLabel = ({ kind }: PendingRequest) => kind === "permission" ? "Approval" : "Question";
export const requestTitle = ({ title, message }: PendingRequest) => title ?? message ?? "Waiting for input";
export const isForm = (request: PendingRequest) => request.kind === "input" && request.mode === "form";

export function formHint(request: PendingRequest): string {
  const fields = Object.keys(request.schema?.properties ?? {});
  if (fields.length === 1) return "Enter the value for " + fields[0];
  return fields.length ? "Enter a JSON object with " + fields.join(", ") : "Enter {} to accept";
}

export function answerChoices(request: PendingRequest): AnswerChoice[] {
  if (request.kind === "permission") return (request.options ?? []).map(({ name, optionId, kind }) => ({
    label: name, flags: { option: optionId }, kind,
  }));
  if (!isForm(request)) return [accept, decline];
  const fields = Object.values(request.schema?.properties ?? {});
  if (!fields.length) return [{ ...accept, flags: { text: "{}" } }, decline];
  if (fields.length !== 1) return [];
  const [field] = fields;
  if (field.type === "boolean") return [
    { label: "True", flags: { text: "true" } },
    { label: "False", flags: { text: "false" } },
    decline,
  ];
  if (field.type !== "string") return [];
  const values = field.enum?.map((value) => ({ const: value })) ?? field.oneOf ?? field.anyOf;
  if (!values?.length) return [];
  return [...values.map(({ const: value, title }: { const?: unknown; title?: string }) => ({
    label: title ?? String(value), flags: { text: String(value) },
  })), decline];
}

export function allowChoice(choices: AnswerChoice[]) {
  return choices.find(({ kind }) => kind === "allow_once") ?? choices.find(({ kind }) => kind === "allow_always");
}

export function rejectChoice(request: PendingRequest, choices: AnswerChoice[]) {
  if (request.kind === "input") return decline;
  return choices.find(({ kind }) => kind === "reject_once") ?? choices.find(({ kind }) => kind === "reject_always");
}

export function quickAnswer(text: string, pending: PendingRequest[]): { id: string; flags: AnswerFlags } | undefined {
  if (!/^\/(?:[1-9]\d*|y|n)$/.test(text)) return;
  if (pending.length !== 1) throw new Error("Short replies require one pending request. Use /answer ID VALUE or /decline ID.");
  const [request] = pending;
  const choices = answerChoices(request);
  const choice = text === "/y" ? allowChoice(choices) : text === "/n" ? rejectChoice(request, choices) : choices[Number(text.slice(1)) - 1];
  if (!choice) throw new Error("That shortcut has no offered answer. Use /answer " + request.id + " VALUE.");
  return { id: request.id, flags: choice.flags };
}
