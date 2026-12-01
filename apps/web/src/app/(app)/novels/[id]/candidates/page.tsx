import { notFound } from "next/navigation";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { CandidatesPanel } from "@/components/novel/candidates-panel";
import { db } from "@/db";
import { batchJob, chapter } from "@/db/schema";
import { formatNumber, timeAgo } from "@/lib/utils";
import { candidateGroups } from "@/server/batch/merge";
import { getNovel } from "@/server/queries";

export default async function CandidatesPage({ params }: { params: Promise<{ id: string }> }) {
    const id = Number((await params).id);
    const d = await getNovel(id);
    if (d.novel.pipeline !== "batch") notFound();
    const [groups, [extracted], jobs, openAdvice] = await Promise.all([
        candidateGroups(db, id),
        db
            .select({ n: sql<number>`count(*)::int` })
            .from(chapter)
            .where(and(eq(chapter.novelId, id), isNotNull(chapter.extractedAt))),
        db.select().from(batchJob).where(eq(batchJob.novelId, id)).orderBy(desc(batchJob.id)).limit(5),
        db
            .select({ id: batchJob.id })
            .from(batchJob)
            .where(and(eq(batchJob.novelId, id), eq(batchJob.kind, "advice"), inArray(batchJob.status, ["in_progress", "canceling", "applying"])))
            .limit(1),
    ]);
    const kindLabel = { extract: "extraction", translate: "translation", advice: "asking the model" } as const;
    return (
        <div className="mx-auto grid w-full max-w-4xl gap-4 px-4 py-6 sm:px-6 lg:px-8">
            <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 rounded-xl border bg-card px-5 py-3.5 text-sm shadow-xs">
                <span>
                    Terms extracted from <span className="font-medium tabular-nums">{formatNumber(extracted.n)}</span> of {formatNumber(d.total)} chapters ·{" "}
                    <span className="font-medium tabular-nums">{formatNumber(d.terms)}</span> in the glossary
                </span>
                {jobs.length > 0 && (
                    <span className="text-xs text-muted-foreground">
                        last batch: {kindLabel[jobs[0].kind]}, {jobs[0].requests} requests, {jobs[0].status.replace("_", " ")}, {timeAgo(jobs[0].createdAt)}
                    </span>
                )}
            </div>
            <CandidatesPanel novelId={id} groups={groups} adviceBatch={openAdvice.length > 0} />
        </div>
    );
}
