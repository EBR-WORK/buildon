"use client";

/**
 * Where edited content is read from and written to.
 *
 * The admin screens only ever talk to `ContentRepository`:
 *
 *   Admin UI ──► ContentRepository ──┬─► SupabaseRepository  (when configured)
 *                                    └─► BrowserRepository   (fallback)
 *
 * The browser implementation is kept, not deleted. It is what runs when the
 * environment has no Supabase in it — a fresh clone, a contributor without
 * keys — and an admin panel that renders a form it can never save is worse
 * than one that saves somewhere local and says so.
 */

import { cloneDefaults, type SiteContent } from "./schema";
import { api, ApiError } from "./api";

export interface ContentRepository {
  /** The current content, falling back to the site's own defaults. */
  load(): Promise<SiteContent>;
  /** Persist the whole document. */
  save(content: SiteContent): Promise<void>;
  /** Discard edits and return to what the repo ships. */
  reset(): Promise<void>;
  /** Where a save ends up, for the editor to say so. */
  readonly destination: string;
}

/** One row per section, which is also how the admin edits. */
const SECTIONS = ["home", "products", "projects", "blog", "faq", "career"] as const;
type Section = (typeof SECTIONS)[number];

/** Raised when somebody else saved the same section first. */
export class ConflictError extends Error {}

const KEY = "buildon.cms.draft.v1";

/**
 * A draft held in the browser. The fallback.
 *
 * Every read and write is wrapped: localStorage throws in private windows and
 * returns nothing when site data has been cleared, and an admin that explodes
 * on a storage error is worse than one that falls back to the defaults.
 */
class BrowserRepository implements ContentRepository {
  readonly destination = "this browser";

  async load(): Promise<SiteContent> {
    try {
      const raw = window.localStorage.getItem(KEY);
      if (!raw) return cloneDefaults();
      /* Merged over the defaults rather than used as-is: a draft saved before a
         new field existed would otherwise come back missing it. */
      return { ...cloneDefaults(), ...(JSON.parse(raw) as SiteContent) };
    } catch {
      return cloneDefaults();
    }
  }

  async save(content: SiteContent): Promise<void> {
    try {
      window.localStorage.setItem(KEY, JSON.stringify(content));
    } catch {
      throw new Error("Could not save — your browser is blocking local storage.");
    }
  }

  async reset(): Promise<void> {
    try {
      window.localStorage.removeItem(KEY);
    } catch {
      /* Nothing stored means nothing to clear. */
    }
  }
}

/**
 * The real one: content in Postgres, one row per section.
 *
 * Two things it does that a naive write-everything version would not:
 *
 * It saves only the sections that changed. The blog is 491 KB and the career
 * page is 1.4 KB; sending both because somebody edited a job title wastes the
 * editor's time on every save and fills content_versions with identical rows.
 *
 * It refuses to overwrite a section somebody else saved in the meantime. Two
 * admins is enough for last-write-wins to quietly destroy an afternoon's work,
 * and the symptom — edits that simply are not there any more — gives no hint
 * about what happened. The stamp taken at load is compared before writing.
 */
/**
 * The content, through our API.
 *
 * The shape is unchanged from the Supabase version because the shape was
 * right: load the six sections, remember what `updated_at` each one had, and
 * refuse a save when somebody else has moved one since.
 *
 * WHAT GOT SIMPLER, AND WHY IT HAD TO BE COMPLICATED BEFORE
 *
 * An upsert refused by a row policy came back with no error and no rows — the
 * policy filtered the write out rather than failing it — so this class had to
 * count the rows it got back to notice that nothing had been saved. Without
 * that count, a save by somebody whose access had been removed looked like it
 * worked.
 *
 * The API says 403 instead. The counting is gone, and so is the class of bug
 * where a new write path forgets to count.
 */
class ApiRepository implements ContentRepository {
  readonly destination = "the database";

  /** updated_at per section as it was when loaded. Null for a missing row. */
  private stamps = new Map<Section, string | null>();

  /** What load() returned, to diff against on save. */
  private loaded: SiteContent | null = null;

  async load(): Promise<SiteContent> {
    const { content: rows, updated } = await api<{
      content: Record<string, object>;
      updated: Record<string, string>;
    }>("/api/content");

    const content = cloneDefaults();
    this.stamps.clear();

    for (const section of SECTIONS) {
      this.stamps.set(section, updated[section] ?? null);
      /* Merged over the defaults, per section, for the same reason the browser
         one does it: a row written before a field existed must not come back
         missing it. Shallow is enough — the shapes below a section are
         replaced wholesale by the editors. */
      if (rows[section]) Object.assign(content[section], rows[section]);
    }

    this.loaded = structuredClone(content);
    return content;
  }

  async save(content: SiteContent): Promise<void> {
    const changed = SECTIONS.filter(
      (section) =>
        !this.loaded ||
        JSON.stringify(content[section]) !== JSON.stringify(this.loaded[section]),
    );
    if (changed.length === 0) return;

    /* One request for every changed section, so the API can check all of
       their stamps before writing any of them. Saving them one at a time
       meant a conflict on the second left the first already committed — an
       error over a half-saved document, with no way to tell which half. */
    try {
      const { updated } = await api<{ updated: Record<string, string> }>("/api/content", {
        method: "PUT",
        body: {
          sections: Object.fromEntries(changed.map((section) => [section, content[section]])),
          expected: Object.fromEntries(
            changed.map((section) => [section, this.stamps.get(section) ?? null]),
          ),
        },
      });
      for (const [section, stamp] of Object.entries(updated)) {
        this.stamps.set(section as Section, stamp);
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        /* The API names the section it refused; the editor's sentence is the
           one a person reads, so the name is folded into it. */
        const named = SECTIONS.find((section) => error.message.includes(section));
        throw new ConflictError(
          `Somebody else saved ${named ? sectionName(named) : "this"} while you were editing. ` +
            "Reload to see their version — saving now would overwrite it.",
        );
      }
      if (error instanceof ApiError && error.status === 403) {
        throw new Error(
          "Nothing was saved. Your account may no longer have permission to edit.",
        );
      }
      throw error;
    }

    this.loaded = structuredClone(content);
  }


  async reset(): Promise<void> {
    /* Writes the shipped content back rather than deleting the rows: the site
       reads these at build time, and a missing row would fall back to the same
       defaults anyway while leaving the table looking half-populated. The
       previous version is kept either way — the API writes it to
       content_versions in the same transaction as the save. */
    await this.save(cloneDefaults());
  }
}


function sectionName(section: Section) {
  return section === "faq" ? "the FAQs" : `the ${section} page`;
}

/**
 * Supabase when it is configured, the browser otherwise.
 *
 * Decided once, at module load, from the presence of the environment — not
 * from whether a session exists. A signed-out admin should see a permission
 * error from the database, which is the truth, rather than silently writing to
 * a local draft nobody will ever publish.
 */
/**
 * The API in the browser, the local draft in a build.
 *
 * Decided once, at module load. `window` is the test: the panel runs in a
 * browser and can reach the API with the person's cookie; a build has neither,
 * and the content it needs comes from content/*.json rather than from here.
 */
export const repository: ContentRepository =
  typeof window === "undefined" ? new BrowserRepository() : new ApiRepository();
