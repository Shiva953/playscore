import type { Metadata } from "next";
import Link from "next/link";
import { DocsNav } from "@/components/docs/docs-content";
import { DOC_SECTIONS } from "@/components/docs/sections";

export const metadata: Metadata = { title: "Docs" };

/** The docs' front page: every section with a line on what it covers. */
export default function Page() {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-8 lg:grid-cols-[180px_minmax(0,1fr)]">
      <aside className="min-w-0">
        <DocsNav />
      </aside>
      <article className="flex min-w-0 flex-col gap-4">
        <h1 className="text-[2rem] leading-[1.12] font-semibold text-ink">Docs</h1>
        <ul className="m-0 flex list-none flex-col p-0">
          {DOC_SECTIONS.map((s) => (
            <li key={s.slug} className="border-b border-rule last:border-b-0">
              <Link href={`/docs/${s.slug}`} className="group flex flex-col gap-1 py-4">
                <span className="text-[1.0625rem] font-medium text-ink underline-offset-4 group-hover:underline">{s.title}</span>
                <span className="max-w-[68ch] text-sm text-soft">{s.summary}</span>
              </Link>
            </li>
          ))}
        </ul>
      </article>
    </div>
  );
}
