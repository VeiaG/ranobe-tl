import { createHash } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import { generateText, Output } from "ai";
import { z } from "zod";
import {
    TERM_TYPES,
    batchParams,
    createModel,
    messageText,
    messageUsage,
    stopProblem,
    type BatchResult,
    type Usage,
    describeTimeline,
    genderTimeline,
    looseKey,
    majorityType,
    resolveCandidates,
    variantsOf,
    wellFormed,
    type Candidate,
    type Gender,
    type Term,
    type TermType,
} from "@ranobe-tl/core";
import type { DB } from "@/db";
import { batchJob, chapter, ignoredTerm, novel, termAdvice, termCandidate, termGender, usageRecord, type TermAdvice } from "@/db/schema";
import { decrypt } from "@/lib/crypto";
import { logEvent } from "@/server/activity";
import { PgGlossaryStore } from "@/server/glossary-store";
import { batchSetup, createBatch, parseCustomId, type BatchRequest } from "./submit";

type CandidateRow = typeof termCandidate.$inferSelect;

function toCandidate(r: CandidateRow): Candidate {
    return { chapter: r.chapter, source: r.source, target: r.target, type: r.type as TermType, gender: (r.gender as Gender | null) ?? null, note: r.note, evidence: r.evidence };
}

function groupBy(rows: CandidateRow[]): Map<string, CandidateRow[]> {
    const groups = new Map<string, CandidateRow[]>();
    for (const r of rows) groups.set(r.groupKey, [...(groups.get(r.groupKey) ?? []), r]);
    return groups;
}

/** Glossary terms by looseKey: a candidate "Sky Towers" belongs to the term "Sky Tower". */
async function termsByKey(store: PgGlossaryStore): Promise<Map<string, Term>> {
    const map = new Map<string, Term>();
    for (const t of await store.allTerms()) if (!map.has(looseKey(t.source))) map.set(looseKey(t.source), t);
    return map;
}

async function ignoredKeys(db: DB, novelId: number): Promise<Set<string>> {
    const rows = await db.select({ source: ignoredTerm.source }).from(ignoredTerm).where(eq(ignoredTerm.novelId, novelId));
    return new Set(rows.map((r) => looseKey(r.source)));
}

async function setStatus(db: DB, ids: number[], status: CandidateRow["status"]) {
    if (ids.length) await db.update(termCandidate).set({ status }).where(inArray(termCandidate.id, ids));
}

/** The source spelled the way most candidates spell it, earliest first on a tie. */
function commonSource(rows: CandidateRow[]): string {
    const counts = new Map<string, number>();
    for (const r of [...rows].sort((a, b) => a.chapter - b.chapter)) counts.set(r.source.trim(), (counts.get(r.source.trim()) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

/**
 * Merges what needs no decision: new terms every chapter agrees on are added, candidates that match the
 * glossary are closed, sources marked "not a term" are dropped. Conflicts stay pending for the Candidates page.
 */
export async function autoResolve(db: DB, novelId: number): Promise<{ added: number; matched: number; conflicts: number; dropped: number }> {
    const rows = await db.select().from(termCandidate).where(and(eq(termCandidate.novelId, novelId), eq(termCandidate.status, "pending")));
    const store = new PgGlossaryStore(db, novelId);
    const terms = await termsByKey(store);
    const ignored = await ignoredKeys(db, novelId);
    const accepted: number[] = [];
    const dismissed: number[] = [];
    const out = { added: 0, matched: 0, conflicts: 0, dropped: 0 };

    for (const [key, group] of groupBy(rows)) {
        const ids = group.map((r) => r.id);
        if (ignored.has(key)) {
            dismissed.push(...ids);
            out.dropped++;
            continue;
        }
        const existing = terms.get(key);
        const res = resolveCandidates(group.map(toCandidate), existing);
        if (res.kind === "conflict") {
            out.conflicts++;
            continue;
        }
        if (res.kind === "add") {
            const term = await store.insertTerm({ ...res.entry, source: commonSource(group), gender: res.entry.genders[0]?.gender });
            terms.set(key, term);
            out.added++;
        } else {
            if (existing && res.gender) {
                if (existing.genders.length) await store.resolveUnknownGender(existing.id, res.gender);
                else await store.setGender(existing.id, existing.firstChapter ?? 1, res.gender);
            }
            out.matched++;
        }
        accepted.push(...ids);
    }
    await setStatus(db, accepted, "accepted");
    await setStatus(db, dismissed, "dismissed");
    return out;
}

export interface CandidateGroup {
    key: string;
    source: string;
    variants: { target: string; count: number; chapters: number[] }[];
    type: TermType;
    types: Record<string, number>;
    timeline: string;
    genders: { fromChapter: number; gender: Gender }[];
    chapters: number;
    firstChapter: number;
    notes: string[];
    reasons: string[];
    existing: { id: number; target: string; type: TermType; gender: string; locked: boolean } | null;
    advice: TermAdvice | null;
}

/** Pending candidates by term, the most frequent first: the main cast comes before one-off names. */
export async function candidateGroups(db: DB, novelId: number): Promise<CandidateGroup[]> {
    const rows = await db
        .select()
        .from(termCandidate)
        .where(and(eq(termCandidate.novelId, novelId), eq(termCandidate.status, "pending")))
        .orderBy(asc(termCandidate.chapter));
    if (!rows.length) return [];
    const terms = await termsByKey(new PgGlossaryStore(db, novelId));
    const advice = new Map((await db.select().from(termAdvice).where(eq(termAdvice.novelId, novelId))).map((a) => [a.groupKey, a.advice]));

    const groups: CandidateGroup[] = [];
    for (const [key, group] of groupBy(rows)) {
        const cands = group.map(toCandidate);
        const existing = terms.get(key);
        const res = resolveCandidates(cands, existing);
        const timeline = genderTimeline(cands);
        const types: Record<string, number> = {};
        for (const c of cands) types[c.type] = (types[c.type] ?? 0) + 1;
        const chapters = new Set(cands.map((c) => c.chapter));
        groups.push({
            key,
            source: existing?.source ?? commonSource(group),
            variants: variantsOf(cands),
            type: existing?.type ?? majorityType(cands),
            types,
            timeline: describeTimeline(timeline),
            genders: timeline,
            chapters: chapters.size,
            firstChapter: Math.min(...chapters),
            notes: [...new Set(cands.map((c) => c.note.trim()).filter(Boolean))].slice(0, 5),
            reasons: res.kind === "conflict" ? res.reasons : [],
            existing: existing
                ? { id: existing.id, target: existing.target, type: existing.type, gender: describeTimeline(existing.genders.filter((g) => g.gender !== "unknown")), locked: existing.locked }
                : null,
            advice: advice.get(key) ?? null,
        });
    }
    return groups.sort((a, b) => b.chapters - a.chapters || a.firstChapter - b.firstChapter);
}

export interface MergeChoice {
    target: string;
    type: TermType;
    note: string;
    /** "timeline": the genders as the chapters show them (m@1 → f@40). */
    gender: Gender | "timeline";
}

/** Writes the chosen entry to the glossary (new term or a change of the existing one) and closes the candidates. */
export async function acceptGroup(db: DB, novelId: number, key: string, choice: MergeChoice): Promise<{ termId: number; changed: boolean }> {
    const group = await db
        .select()
        .from(termCandidate)
        .where(and(eq(termCandidate.novelId, novelId), eq(termCandidate.groupKey, key), eq(termCandidate.status, "pending")));
    if (!group.length) throw new Error("Nothing left to merge for this term");
    const target = choice.target.trim();
    if (!target) throw new Error("Give the translation");
    const store = new PgGlossaryStore(db, novelId);
    const existing = (await termsByKey(store)).get(key);
    const firstChapter = Math.min(...group.map((r) => r.chapter), existing?.firstChapter ?? Infinity);
    const timeline = choice.gender === "timeline" ? genderTimeline(group.map(toCandidate)) : [];

    let termId: number;
    let changed = false;
    if (existing) {
        if (existing.locked && existing.target !== target) throw new Error("The term is locked in the glossary; unlock it first");
        changed = existing.target !== target;
        await store.updateTerm(existing.id, { target, type: choice.type, note: choice.note.trim() });
        termId = existing.id;
    } else {
        const term = await store.insertTerm({ source: commonSource(group), target, type: choice.type, note: choice.note.trim(), firstChapter });
        termId = term.id;
    }
    // the gender is set as a whole: a single one from the first chapter, or the timeline
    await db.delete(termGender).where(eq(termGender.termId, termId));
    if (choice.type === "person") {
        const entries = choice.gender === "timeline" ? timeline : [{ fromChapter: firstChapter, gender: choice.gender }];
        const genders = entries.length ? entries : [{ fromChapter: firstChapter, gender: "unknown" as Gender }];
        genders[0] = { ...genders[0], fromChapter: Math.min(genders[0].fromChapter, firstChapter) };
        for (const g of genders) await store.setGender(termId, g.fromChapter, g.gender);
    }
    await setStatus(db, group.map((r) => r.id), "accepted");
    await db.delete(termAdvice).where(and(eq(termAdvice.novelId, novelId), eq(termAdvice.groupKey, key)));
    return { termId, changed };
}

/** Closes the candidates without touching the glossary; `notATerm` also drops the source from future extractions. */
export async function dismissGroup(db: DB, novelId: number, key: string, notATerm: boolean): Promise<void> {
    const group = await db
        .select()
        .from(termCandidate)
        .where(and(eq(termCandidate.novelId, novelId), eq(termCandidate.groupKey, key), eq(termCandidate.status, "pending")));
    if (!group.length) return;
    if (notATerm) await new PgGlossaryStore(db, novelId).ignore(commonSource(group));
    await setStatus(db, group.map((r) => r.id), "dismissed");
    await db.delete(termAdvice).where(and(eq(termAdvice.novelId, novelId), eq(termAdvice.groupKey, key)));
}

export interface Snippet {
    chapter: number;
    before: string;
    match: string;
    after: string;
    /** The translation the extraction proposed in that chapter. */
    target: string;
}

const SNIPPET_CHARS = 220;
const MAX_SNIPPETS = 8;

/** Up to a few chapters spread over the whole range: the first, the last and some between. */
function spread<T>(items: T[], n: number): T[] {
    if (items.length <= n) return items;
    return Array.from({ length: n }, (_, i) => items[Math.round((i * (items.length - 1)) / (n - 1))]);
}

/** Where the term occurs, from the sources of the chapters it was found in. */
export async function groupSnippets(db: DB, novelId: number, key: string): Promise<Snippet[]> {
    const rows = await db
        .select()
        .from(termCandidate)
        .where(and(eq(termCandidate.novelId, novelId), eq(termCandidate.groupKey, key)))
        .orderBy(asc(termCandidate.chapter));
    const byChapter = new Map(rows.map((r) => [r.chapter, r]));
    const picked = spread([...byChapter.keys()], MAX_SNIPPETS);
    if (!picked.length) return [];
    const sources = await db
        .select({ index: chapter.index, source: chapter.source })
        .from(chapter)
        .where(and(eq(chapter.novelId, novelId), inArray(chapter.index, picked)));
    const spellings = [...new Set(rows.map((r) => r.source.trim()))].sort((a, b) => b.length - a.length);
    const out: Snippet[] = [];
    for (const s of sources.sort((a, b) => a.index - b.index)) {
        const lower = s.source.toLowerCase();
        let at = -1;
        let word = "";
        for (const sp of spellings) {
            at = lower.indexOf(sp.toLowerCase());
            if (at !== -1) {
                word = s.source.slice(at, at + sp.length);
                break;
            }
        }
        const cand = byChapter.get(s.index)!;
        if (at === -1) {
            if (cand.evidence) out.push({ chapter: s.index, before: "", match: "", after: cand.evidence, target: cand.target });
            continue;
        }
        const start = Math.max(0, at - SNIPPET_CHARS);
        const end = Math.min(s.source.length, at + word.length + SNIPPET_CHARS);
        out.push({
            chapter: s.index,
            // a cut can split an emoji: the half left over would make the "Ask the model" request invalid JSON
            before: wellFormed((start > 0 ? "…" : "") + s.source.slice(start, at).replace(/\s+/g, " ")),
            match: word,
            after: wellFormed(s.source.slice(at + word.length, end).replace(/\s+/g, " ") + (end < s.source.length ? "…" : "")),
            target: cand.target,
        });
    }
    return out;
}

const AdviceSchema = z.object({
    target: z.string().describe("the translation to use everywhere, nominative case"),
    type: z.enum(TERM_TYPES),
    gender: z.enum(["m", "f", "unknown"]).describe('for type "person" only; "unknown" otherwise'),
    note: z.string().describe("a few words: who or what it is"),
    reason: z.string().describe("one or two sentences: why this choice"),
});

/** The same schema for a batch request (structured outputs take plain JSON Schema). */
const ADVICE_JSON_SCHEMA = (() => {
    const { $schema: _, ...schema } = z.toJSONSchema(AdviceSchema) as Record<string, unknown>;
    return schema;
})();

/** Advice needs a short answer; the room is for the model's thinking. */
const ADVICE_MAX_TOKENS = 16000;

type NovelConfig = Awaited<ReturnType<typeof batchSetup>>["config"];

/** The system prompt and the question about one conflicting term, for a request on its own or in a batch. */
function advicePrompt(config: NovelConfig, group: CandidateGroup, snippets: Snippet[]): { system: string; prompt: string } {
    const system = `You keep the glossary of a ${config.sourceLanguage} → ${config.targetLanguage} translation of a web novel consistent.
${config.novel.title ? `Novel: ${config.novel.title}\n` : ""}${config.novel.synopsis ? `Synopsis: ${config.novel.synopsis}\n` : ""}
Several chapters proposed different entries for one term. Choose the one entry the whole translation will use.
- Prefer the translation that is correct for the term's meaning across all the excerpts, then the most consistent and natural one in ${config.targetLanguage}; frequency is a hint, not a rule.
- Titles and ranks are type "rank" and have no gender: give the base (masculine or neutral) form; the translator puts it in the holder's gender. A title held by a woman is not a reason for a feminine entry.
- For a person, a gender that changes between chapters is usually a mistake of one chapter; choose the gender the excerpts support.${config.instructions ? `\n\nNotes from the user about this novel:\n${config.instructions}` : ""}`;

    const lines = [
        `Term: ${group.source}`,
        group.existing ? `In the glossary now: ${group.existing.target} [${group.existing.type}${group.existing.gender ? `, ${group.existing.gender}` : ""}]` : "Not in the glossary yet.",
        `Proposed translations: ${group.variants.map((v) => `${v.target} (${v.count}× in chapters ${v.chapters.slice(0, 8).join(", ")}${v.chapters.length > 8 ? ", …" : ""})`).join("; ")}`,
        `Proposed types: ${Object.entries(group.types).map(([t, c]) => `${t} ${c}×`).join(", ")}`,
        group.timeline ? `Genders by chapter: ${group.timeline}` : "",
        group.notes.length ? `Notes: ${group.notes.join(" | ")}` : "",
        "",
        "Excerpts from the source:",
        ...snippets.map((s) => `[chapter ${s.chapter}, proposed "${s.target}"] ${s.before}${s.match}${s.after}`),
    ]
        .filter((l) => l !== "")
        .join("\n");
    return { system: wellFormed(system), prompt: wellFormed(lines) };
}

/** A gender only for a person; kept until the term is merged or dismissed. */
async function saveAdvice(db: DB, novelId: number, key: string, output: z.infer<typeof AdviceSchema>): Promise<TermAdvice> {
    const advice = { ...output, gender: output.type === "person" ? output.gender : "unknown" };
    await db
        .insert(termAdvice)
        .values({ novelId, groupKey: key, advice })
        .onConflictDoUpdate({ target: [termAdvice.novelId, termAdvice.groupKey], set: { advice, createdAt: new Date() } });
    return advice;
}

/** Asks the novel's model which entry to keep for a conflicting term; the answer is kept until the term is merged. */
export async function adviseGroup(db: DB, novelId: number, key: string): Promise<TermAdvice> {
    const [n] = await db.select().from(novel).where(eq(novel.id, novelId));
    if (!n) throw new Error("Novel not found");
    const group = (await candidateGroups(db, novelId)).find((g) => g.key === key);
    if (!group) throw new Error("Nothing left to merge for this term");
    const { key: apiKey, config, model } = await batchSetup(db, n);
    const setup = createModel(config, decrypt(apiKey.encryptedKey));
    const { system, prompt } = advicePrompt(config, group, await groupSnippets(db, novelId, key));

    const record =(usage: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number } | undefined, ok: boolean) =>
        db.insert(usageRecord).values({
            novelId,
            novelTitle: n.title,
            keyId: apiKey.id,
            provider: apiKey.provider,
            model,
            inputTokens: usage?.inputTokens ?? 0,
            cachedTokens: usage?.cachedInputTokens ?? 0,
            outputTokens: usage?.outputTokens ?? 0,
            ok,
        });
    let output: z.infer<typeof AdviceSchema>;
    try {
        const res = await generateText({ model: setup.model, system, prompt, providerOptions: setup.providerOptions, output: Output.object({ schema: AdviceSchema }) });
        await record(res.usage, true);
        output = res.output;
    } catch (error) {
        const usage = (error as { usage?: Parameters<typeof record>[0] }).usage;
        if (usage) await record(usage, false);
        throw error;
    }
    return saveAdvice(db, novelId, key, output);
}

/** The request id part of a group key: keys hold any character, request ids only [a-zA-Z0-9_-]. */
export function adviceKeyHash(key: string): string {
    return createHash("sha1").update(key).digest("hex").slice(0, 24);
}

/** One "Ask the model" request of a batch. */
async function adviceRequest(db: DB, novelId: number, config: NovelConfig, model: string, group: CandidateGroup, attempt: number): Promise<BatchRequest> {
    const { system, prompt } = advicePrompt(config, group, await groupSnippets(db, novelId, group.key));
    return {
        custom_id: `a-${adviceKeyHash(group.key)}-${attempt}`,
        params: batchParams({ model, system, prompt, maxTokens: ADVICE_MAX_TOKENS, effort: config.effort, schema: ADVICE_JSON_SCHEMA }),
    };
}

/**
 * "Ask the model" about many terms as one batch. Each term is its own request, as when asked one by one:
 * the model never sees the other terms, so nothing is lost by sending them together. Returns how many went out.
 */
export async function submitAdvice(db: DB, novelId: number, keys: string[]): Promise<number> {
    const [n] = await db.select().from(novel).where(eq(novel.id, novelId));
    if (!n) throw new Error("Novel not found");
    const open = await db
        .select({ id: batchJob.id })
        .from(batchJob)
        .where(and(eq(batchJob.novelId, novelId), eq(batchJob.kind, "advice"), inArray(batchJob.status, ["in_progress", "canceling", "applying"])))
        .limit(1);
    if (open.length) throw new Error("The model is already being asked about terms in a batch; wait for it to finish");
    const { config, model } = await batchSetup(db, n);
    const wanted = new Set(keys);
    const groups = (await candidateGroups(db, novelId)).filter((g) => wanted.has(g.key));
    if (!groups.length) throw new Error("Nothing left to ask about: these terms were merged meanwhile");
    const requests: BatchRequest[] = [];
    for (const g of groups) requests.push(await adviceRequest(db, novelId, config, model, g, 1));
    await createBatch(db, n, "advice", requests, []);
    await logEvent(db, novelId, "info", `the model is asked about ${requests.length} terms (batch)`);
    return requests.length;
}

/**
 * Keeps the advice that came back. A term merged or dismissed while the batch ran has no group any more and
 * its answer is dropped; a reply that is not valid advice goes out again until the attempts run out.
 */
export async function applyAdvice(
    db: DB,
    novelId: number,
    results: BatchResult[],
    setup: Pick<Awaited<ReturnType<typeof batchSetup>>, "config" | "model">,
    canceled: boolean,
    recordUsage: (usage: Usage, ok: boolean, attempt: number) => Promise<void>
): Promise<{ requests: BatchRequest[]; advised: number; failed: number; gone: number }> {
    const groups = new Map((await candidateGroups(db, novelId)).map((g) => [adviceKeyHash(g.key), g]));
    const retry: BatchRequest[] = [];
    let advised = 0;
    let failed = 0;
    let gone = 0;
    for (const r of results) {
        const id = parseCustomId(r.custom_id);
        if (id?.kind !== "advice") continue;
        const group = groups.get(id.keyHash);
        let problem: string;
        if (r.result.type === "succeeded") {
            const message = r.result.message;
            const parsed = AdviceSchema.safeParse(parseJson(messageText(message)));
            problem = stopProblem(message) ?? (parsed.success ? "" : "the reply is not valid advice");
            await recordUsage(messageUsage(message), !problem && !!group, id.attempt);
            if (!group) {
                gone++;
                continue;
            }
            if (!problem && parsed.success) {
                await saveAdvice(db, novelId, group.key, parsed.data);
                advised++;
                continue;
            }
        } else {
            if (!group) {
                gone++;
                continue;
            }
            problem =
                r.result.type === "errored"
                    ? `request failed: ${r.result.error.error.message}`
                    : r.result.type === "expired"
                      ? "the batch expired before this request ran"
                      : "canceled";
        }
        if (canceled || r.result.type === "canceled") continue;
        if (id.attempt < setup.config.maxAttempts) {
            retry.push(await adviceRequest(db, novelId, setup.config, setup.model, group, id.attempt + 1));
        } else {
            failed++;
            await logEvent(db, novelId, "warning", `asking the model about "${group.source}" failed: ${problem}`);
        }
    }
    return { requests: retry, advised, failed, gone };
}

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}
