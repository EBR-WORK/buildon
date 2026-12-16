"use client";

/**
 * Job applications: the careers form writes one, the admin panel reads them.
 *
 * The CV goes to a private bucket and the row stores its path, never a URL —
 * there is no public URL to store. An editor gets a link that expires, made at
 * the moment they ask for it.
 */

import { api, ApiError } from "./api";

export type Application = {
  id: number;
  created_at: string;
  job: string;
  first_name: string;
  last_name: string;
  email: string;
  phone: string;
  qualification: string | null;
  experience: string | null;
  ctc: string | null;
  preference: string | null;
  cv_path: string | null;
  cv_name: string | null;
  handled: boolean;
  handled_at: string | null;
  note: string | null;
};

export type NewApplication = {
  job: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  qualification?: string;
  experience?: string;
  ctc?: string;
  preference?: string;
};

const orNull = (value: string | undefined) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

/**
 * Store an application, with its CV if there is one.
 *
 * The file goes first. If it fails the application is still submitted without
 * it — a CV that would not upload is a reason to ask for it by email, never a
 * reason to throw away someone's application.
 */
export async function submitApplication(entry: NewApplication, cv?: File | null) {
  /* The CV rides with the application in one request, as base64. Two steps
     would leave a file on the server every time somebody changed their mind
     on the last screen, with nothing pointing at it to say so. */
  let cvData: string | undefined;
  if (cv && cv.size > 0) {
    const bytes = new Uint8Array(await cv.arrayBuffer());
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    cvData = btoa(binary);
  }

  try {
    await api("/api/public/applications", {
      body: {
        job: entry.job.trim(),
        first_name: entry.firstName.trim(),
        last_name: entry.lastName.trim(),
        email: entry.email.trim(),
        phone: entry.phone.trim(),
        qualification: orNull(entry.qualification),
        experience: orNull(entry.experience),
        ctc: orNull(entry.ctc),
        preference: orNull(entry.preference),
        cv: cvData,
        cv_name: cv?.name,
        cv_type: cv?.type || "application/pdf",
      },
    });
    return { cvStored: Boolean(cvData) };
  } catch (error) {
    /* A CV the server refused — not a PDF, or too large — must not cost
       somebody their application. Sent again without it, and the form is told
       so it can say the CV did not make it rather than letting them believe
       it did. */
    if (cvData && error instanceof ApiError && (error.status === 415 || error.status === 413)) {
      await api("/api/public/applications", {
        body: {
          job: entry.job.trim(),
          first_name: entry.firstName.trim(),
          last_name: entry.lastName.trim(),
          email: entry.email.trim(),
          phone: entry.phone.trim(),
          qualification: orNull(entry.qualification),
          experience: orNull(entry.experience),
          ctc: orNull(entry.ctc),
          preference: orNull(entry.preference),
        },
      });
      return { cvStored: false };
    }
    throw error;
  }
}

/**
 * Where HR reads a CV.
 *
 * An API path, not a storage URL. The file sits outside public_html and the
 * endpoint checks canManageJobs on every request — the path is a uuid, which
 * makes it hard to guess and does not make it a permission.
 */
export function cvLink(id: number) {
  const base = (process.env.NEXT_PUBLIC_API_URL ?? "").replace(/\/$/, "");
  return `${base}/api/applications/${id}/cv`;
}

/* ------------------------------------------------------------------ admin */

export async function listApplications(): Promise<Application[]> {
  const { applications } = await api<{ applications: Application[] }>("/api/applications");
  return applications;
}

export async function setApplicationHandled(id: number, handled: boolean) {
  await api(`/api/applications/${id}`, { method: "PATCH", body: { handled } });
}

export async function deleteApplication(id: number) {
  await api(`/api/applications/${id}`, { method: "DELETE" });
}
