// The Todos view's filter bar: the board's query language (src/lib/boardFilter.ts,
// same parser, clause editing and completions) over issues and PRs.
//
//   5296 posix                 free text: title, number, author, labels, project, body
//   is:pr -is:draft            kind and draft
//   role:review,assigned       why it is on the list (see ROLE_OF)
//   author:alice label:bug     free-valued, completed from the rows on screen
//
// Free text also goes to the forge as a search (`todoServerSearch`), so a
// query reaches past the one page a repo-wide list holds.

import type { BoardQuery, FilterGrammar } from "./boardFilter";
import type { TodoItem } from "@/store/todos";

export const TODO_QUALIFIERS = ["is", "role", "project", "author", "label"] as const;
export type TodoQualifier = (typeof TODO_QUALIFIERS)[number];

export const TODO_ROLES = ["assigned", "review", "authored", "mentioned", "none"] as const;

export const TODOS_GRAMMAR: FilterGrammar<TodoQualifier> = {
  keys: TODO_QUALIFIERS,
  aliases: { repo: "project", type: "is", reason: "role" },
  enums: { is: ["issue", "pr", "draft"], role: TODO_ROLES },
};

/** An item's `role:` value. `none` is a repo-wide row with no tie to you. */
export const ROLE_OF: Record<TodoItem["action"], (typeof TODO_ROLES)[number]> = {
  assigned: "assigned",
  review_requested: "review",
  authored: "authored",
  mentioned: "mentioned",
  open: "none",
};

const fieldsOf = (item: TodoItem) => item.kind === "issue"
  ? { number: item.issue.number, title: item.issue.title, author: item.issue.author, labels: item.issue.labels, body: item.issue.body }
  : { number: item.pr.number, title: item.pr.title, author: item.pr.author, labels: [] as string[], body: item.pr.body };

function clauseMatches(item: TodoItem, key: TodoQualifier, v: string): boolean {
  const f = fieldsOf(item);
  switch (key) {
    case "is":
      return v === "issue" ? item.kind === "issue"
        : v === "pr" ? item.kind === "pr"
        : v === "draft" ? item.kind === "pr" && item.pr.draft
        : false;
    case "role": return ROLE_OF[item.action] === v;
    case "project": return item.projectName.toLowerCase() === v;
    case "author": return f.author.toLowerCase() === v;
    case "label": return f.labels.some((l) => l.toLowerCase() === v);
  }
}

/** Free text: the body too, because the forge search that brought a row in
 *  matched it there, and dropping it again here would look like a miss. */
function textMatches(item: TodoItem, text: string): boolean {
  const f = fieldsOf(item);
  const num = text.replace(/^[#!]/, "");
  if (num && /^\d+$/.test(num) && String(f.number).includes(num)) return true;
  return [f.title, f.author, item.projectName, f.body, ...f.labels].some((s) => s.toLowerCase().includes(text));
}

/** `fromSearch`: the row came from the forge search for this query's text,
 *  which matched it on the forge's own terms (comments, stemmed words), so
 *  its positive text terms are not judged again here. Clauses and negated
 *  terms still are. */
export function todoMatches(item: TodoItem, q: BoardQuery<TodoQualifier>, fromSearch = false): boolean {
  for (const c of q.clauses) {
    if (c.values.some((v) => clauseMatches(item, c.key, v)) === c.negated) return false;
  }
  for (const t of q.terms) {
    if (fromSearch && !t.negated) continue;
    if (textMatches(item, t.text) === t.negated) return false;
  }
  return true;
}

/** The forge search for a query: its positive free text, or "" for none.
 *  One character is no search worth a round trip. */
export function todoServerSearch(q: BoardQuery<TodoQualifier>): string {
  const text = q.terms.filter((t) => !t.negated).map((t) => t.text.replace(/^[#!](?=\d)/, "")).join(" ").trim();
  return text.length >= 2 ? text : "";
}
