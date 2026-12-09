import React, { useState } from "react";
import { Button } from "./components/ui/button";
import { ActionLink } from "./action-link";
import {
  Field,
  FieldSet,
  FieldLegend,
  FieldLabel,
  FieldDescription,
  FieldError,
} from "./components/ui/field";
import { Textarea } from "./components/ui/textarea";

function validForm(fields: any) {
  if (!Array.isArray(fields) || !fields.length) return false;
  const earlier = new Set();
  for (const spec of fields) {
    if (
      !spec ||
      typeof spec.key !== "string" ||
      !spec.key ||
      earlier.has(spec.key) ||
      ![
        "string",
        "number",
        "integer",
        "boolean",
        "multiselect",
        "external",
      ].includes(spec.type) ||
      (spec.when !== undefined &&
        (!Array.isArray(spec.when) ||
          spec.when.some(
            (condition) =>
              !condition ||
              !earlier.has(condition.key) ||
              !["eq", "neq"].includes(condition.op) ||
              !["string", "number", "boolean"].includes(typeof condition.value),
          ))) ||
      (spec.options !== undefined &&
        (!Array.isArray(spec.options) ||
          spec.options.some(
            (option) =>
              !option ||
              typeof option.label !== "string" ||
              typeof option.value !== "string",
          ))) ||
      (spec.type === "multiselect" && !Array.isArray(spec.options)) ||
      (spec.type === "external" &&
        (!URL.canParse(spec.url) ||
          !["http:", "https:"].includes(new URL(spec.url).protocol)))
    )
      return false;
    earlier.add(spec.key);
  }
  return true;
}

type Option = { label: string; value: any; description?: string };
type Draft = { selected: any[]; custom: string; touched: boolean };
const blank = (): Draft => ({ selected: [], custom: "", touched: false });
const optionsFor = (spec: any): Option[] =>
  spec.type === "boolean"
    ? [
        { label: "Yes", value: true },
        { label: "No", value: false },
      ]
    : (spec.options ?? []).map((o: any) =>
        typeof o === "string"
          ? { label: o, value: o }
          : { ...o, value: o.value ?? o.label },
      );
function Choices({
  options,
  multiple,
  custom,
  name,
  draft,
  update,
}: {
  options: Option[];
  multiple: boolean;
  custom: boolean;
  name: string;
  draft: Draft;
  update: (d: Draft) => void;
}) {
  return (
    <>
      {options.map((o, index) => (
        <FieldLabel className="choice" key={index}>
          <input
            type={multiple ? "checkbox" : "radio"}
            name={name}
            checked={draft.selected.includes(o.value)}
            onChange={(e) =>
              update({
                ...draft,
                touched: true,
                selected: multiple
                  ? e.target.checked
                    ? options
                        .filter(
                          (option) =>
                            option.value === o.value ||
                            draft.selected.includes(option.value),
                        )
                        .map((option) => option.value)
                    : draft.selected.filter((v) => v !== o.value)
                  : [o.value],
              })
            }
          />
          <span>
            {o.label}
            {o.description && (
              <small className="option-description">{o.description}</small>
            )}
          </span>
        </FieldLabel>
      ))}
      {custom && (
        <Field>
          <FieldLabel>
            {options.length ? "Custom answer" : "Answer"}
            <input
              onInput={(e) =>
                update({
                  ...draft,
                  custom: e.currentTarget.value,
                  touched: true,
                })
              }
            />
          </FieldLabel>
        </Field>
      )}
    </>
  );
}
function selection(draft: Draft, multiple: boolean, required = false) {
  const selected = [...draft.selected];
  if (draft.custom.trim()) {
    if (!multiple && selected.length)
      throw new Error("Choose an option or enter a custom answer.");
    selected.push(draft.custom);
  }
  if (required && !selected.length)
    throw new Error("Select or enter an answer.");
  return selected;
}
const hiddenBySpec = (spec: any) =>
  spec.hidden && (Object.hasOwn(spec, "default") || !spec.required);
function formValues(fields: any[], drafts: Draft[], validate = false) {
  const answer = Object.create(null);
  const active: boolean[] = [];
  for (const [i, spec] of fields.entries()) {
    const visible = (spec.when ?? []).every(
      (c: any) =>
        Object.hasOwn(answer, c.key) &&
        (c.op === "eq"
          ? Array.isArray(answer[c.key])
            ? answer[c.key].includes(c.value)
            : answer[c.key] === c.value
          : !(Array.isArray(answer[c.key])
              ? answer[c.key].includes(c.value)
              : answer[c.key] === c.value)),
    );
    active.push(visible);
    if (!visible) continue;
    const d = drafts[i] ?? blank();
    let value: any;
    if (!hiddenBySpec(spec)) {
      if (spec.type === "external")
        value = d.selected.length ? true : undefined;
      else if (["integer", "number"].includes(spec.type))
        value = d.custom === "" ? undefined : Number(d.custom);
      else if (spec.type === "string" && !spec.options?.length)
        value = d.custom.trim() ? d.custom : undefined;
      else {
        let values: any[];
        try {
          values = selection(d, spec.type === "multiselect");
        } catch (e) {
          if (validate) throw e;
          values = [];
        }
        value =
          spec.type === "multiselect"
            ? values.length || Object.hasOwn(spec, "default") || d.touched
              ? values
              : undefined
            : values[0];
      }
    }
    if (value !== undefined) answer[spec.key] = value;
    else if (Object.hasOwn(spec, "default")) answer[spec.key] = spec.default;
    if (validate) {
      if (
        (spec.required || spec.type === "external") &&
        (!Object.hasOwn(answer, spec.key) ||
          (spec.type === "multiselect" &&
            !Object.hasOwn(spec, "default") &&
            !answer[spec.key].length))
      )
        throw new Error("Answer " + (spec.title || spec.key) + ".");
      if (
        ["number", "integer"].includes(spec.type) &&
        Object.hasOwn(answer, spec.key) &&
        (!Number.isFinite(answer[spec.key]) ||
          (spec.type === "integer" && !Number.isInteger(answer[spec.key])))
      )
        throw new Error("Enter a valid number.");
    }
  }
  return { answer, active };
}

export function NativeRequest({
  interaction,
  send,
  disabled,
}: {
  interaction: any;
  send: (decision: any) => Promise<void>;
  disabled: boolean;
}) {
  const { type, request: native } = interaction;
  const form = type === "form" && validForm(native?.fields);
  const question =
    type === "question" &&
    Array.isArray(native?.questions) &&
    native.questions.length > 0 &&
    native.questions.every(
      (q: any) =>
        q &&
        typeof q.question === "string" &&
        (q.options === undefined ||
          (Array.isArray(q.options) &&
            q.options.every(
              (o: any) =>
                typeof o === "string" || (o && typeof o.label === "string"),
            ))),
    );
  const valid = typeof native?.id === "string" && !!native.id;
  const [drafts, setDrafts] = useState<Draft[]>(() =>
    form
      ? native.fields.map((s: any) => ({
          ...blank(),
          selected:
            s.type === "multiselect" && Array.isArray(s.default)
              ? optionsFor(s)
                  .filter((o) => s.default.includes(o.value))
                  .map((o) => o.value)
              : [],
        }))
      : [],
  );
  const [error, setError] = useState("");
  const update = (i: number, d: Draft) =>
    setDrafts((old) => Object.assign([...old], { [i]: d }));
  const run = async (action: () => any) => {
    setError("");
    try {
      await send(action());
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const reject = () => run(() => ({ type: "reject" }));
  const active = form ? formValues(native.fields, drafts).active : [];
  return (
    <FieldSet className="request" disabled={disabled}>
      {!valid || (!form && !question && type !== "permission") ? (
        <>
          <h3>OpenCode request</h3>
          <p>
            This request cannot be answered here. Answer in OpenCode or dismiss
            it.
          </p>
          {valid && ["permission", "question", "form"].includes(type) && (
            <Button
              type="button"
              variant="outline"
              data-variant="outline"
              onClick={reject}
            >
              Dismiss
            </Button>
          )}
        </>
      ) : type === "permission" ? (
        <>
          <h3>Permission requested</h3>
          <p>{native.permission ?? native.action ?? "Action not specified"}</p>
          {native.tool?.name && <p>Tool: {native.tool.name}</p>}
          {native.tool?.input && (
            <p className="preserved">
              {JSON.stringify(native.tool.input, null, 2)}
            </p>
          )}
          {(native.patterns ?? native.resources ?? []).map(
            (resource: string, i: number) => (
              <p key={i}>{resource}</p>
            ),
          )}
          <div className="actions">
            <Button
              type="button"
              onClick={() => run(() => ({ type: "reply", reply: "once" }))}
            >
              Allow once
            </Button>
            <Button
              type="button"
              variant="outline"
              data-variant="outline"
              onClick={() => run(() => ({ type: "reply", reply: "always" }))}
            >
              Always allow
            </Button>
            <Button
              type="button"
              variant="outline"
              data-variant="outline"
              onClick={reject}
            >
              Reject
            </Button>
          </div>
        </>
      ) : (
        <>
          <h3>{native.title || (question ? "Question" : "OpenCode form")}</h3>
          <form
            className="question-form"
            onSubmit={(e) => {
              e.preventDefault();
              void run(() =>
                question
                  ? {
                      type: "answer",
                      answers: native.questions.map((q: any, i: number) =>
                        selection(drafts[i] ?? blank(), !!q.multiple, true),
                      ),
                    }
                  : {
                      type: "answer",
                      answer: formValues(native.fields, drafts, true).answer,
                    },
              );
            }}
          >
            {question
              ? native.questions.map((q: any, i: number) => (
                  <FieldSet key={i}>
                    <FieldLegend>{q.header || `Question ${i + 1}`}</FieldLegend>
                    <FieldDescription>{q.question}</FieldDescription>
                    <Choices
                      options={optionsFor(q)}
                      multiple={!!q.multiple}
                      custom={q.custom !== false}
                      name={`q${i}`}
                      draft={drafts[i] ?? blank()}
                      update={(d) => update(i, d)}
                    />
                  </FieldSet>
                ))
              : native.fields.map((s: any, i: number) => {
                  const d = drafts[i] ?? blank();
                  const hidden = !active[i] || hiddenBySpec(s);
                  const text = (value: string) =>
                    update(i, { ...d, custom: value, touched: true });
                  return (
                    <FieldSet key={i} hidden={hidden} disabled={hidden}>
                      <FieldLegend>{s.title || s.key}</FieldLegend>
                      {s.description && (
                        <FieldDescription>{s.description}</FieldDescription>
                      )}
                      {hiddenBySpec(s) ? null : s.type === "external" ? (
                        <>
                          <ActionLink
                            href={s.url}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            Open link
                          </ActionLink>
                          <FieldLabel className="choice">
                            <input
                              type="checkbox"
                              checked={!!d.selected.length}
                              onChange={(e) =>
                                update(i, {
                                  ...d,
                                  selected: e.target.checked ? [true] : [],
                                  touched: true,
                                })
                              }
                            />
                            I finished
                          </FieldLabel>
                        </>
                      ) : ["number", "integer"].includes(s.type) ? (
                        <Field>
                          <FieldLabel>
                            Answer
                            <input
                              type="number"
                              step={s.type === "integer" ? "1" : "any"}
                              onInput={(e) => text(e.currentTarget.value)}
                            />
                          </FieldLabel>
                        </Field>
                      ) : s.type === "string" && !s.options?.length ? (
                        <Field>
                          <FieldLabel>
                            Answer
                            <Textarea
                              onInput={(e) => text(e.currentTarget.value)}
                            />
                          </FieldLabel>
                        </Field>
                      ) : (
                        <Choices
                          options={optionsFor(s)}
                          multiple={s.type === "multiselect"}
                          custom={
                            s.type !== "boolean" &&
                            (s.custom || !s.options?.length)
                          }
                          name={`f${i}`}
                          draft={d}
                          update={(v) => update(i, v)}
                        />
                      )}
                    </FieldSet>
                  );
                })}
            <div className="actions">
              <Button type="submit">
                {question ? "Submit answers" : "Submit form"}
              </Button>
              <Button
                type="button"
                variant="outline"
                data-variant="outline"
                onClick={reject}
              >
                Dismiss
              </Button>
            </div>
          </form>
        </>
      )}
      {error && <FieldError>{error}</FieldError>}
    </FieldSet>
  );
}
