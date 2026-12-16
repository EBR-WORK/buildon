"use client";

/**
 * Enquiries, as the website writes them. Reading them back is leads.ts.
 *
 * The write goes straight from the browser to Postgres with the publishable
 * key, which is what makes it portable — there is no server in this project,
 * and the previous two routes both belonged to someone else. A `mailto:` link
 * hands the message back to the visitor and asks them to send it; Netlify
 * Forms works only while the site is on Netlify. Moving the site to another
 * host silently breaks the second one, with nothing in the build to say so.
 *
 * What stops the table filling with rubbish is not this file. Anything here
 * can be skipped by anyone who opens devtools and calls Supabase directly, so
 * the real limits are the length checks in the insert policy — see
 * 0003_enquiries.sql. The checks below exist to give a person a sensible error
 * before they press send.
 */

import { api } from "./api";

export type Enquiry = {
  id: number;
  created_at: string;
  name: string;
  email: string;
  phone: string;
  message: string;
  company: string | null;
  enquiry_type: string | null;
  product: string | null;
  quantity: number | null;
  city: string | null;
  country: string | null;
  source: string | null;
  page: string | null;
  handled: boolean;
  handled_at: string | null;
  note: string | null;
};

export type NewEnquiry = {
  name: string;
  email: string;
  phone: string;
  message: string;
  company?: string;
  enquiryType?: string;
  product?: string;
  /** Tons. Undefined means not asked; the form only asks once a product is picked. */
  quantity?: number;
  /**
   * The branch the visitor chose, as places.id.
   *
   * The same column the leads screen assigns, deliberately: it is the one
   * question "which branch" and a lead that arrives already pointing at Pune
   * is a lead nobody has to route. Staff can still change it, and do.
   */
  placeId?: number;
  /** Where the browser appeared to be. A hint, often absent — see lib/geo.ts. */
  city?: string;
  country?: string;
  source?: string;
  page?: string;
};

/**
 * Record an enquiry.
 *
 * Throws on failure so the form can fall back to a mail draft rather than
 * telling someone their message was received when it was not.
 */
export async function submitEnquiry(entry: NewEnquiry) {
  /* Throws on failure so the form can fall back to a mail draft rather than
     telling somebody their message was received when it was not. */
  await api("/api/public/enquiries", {
    body: {
      name: entry.name,
      email: entry.email,
      phone: entry.phone,
      message: entry.message,
      company: entry.company,
      enquiryType: entry.enquiryType,
      product: entry.product,
      quantity: entry.quantity,
      city: entry.city,
      country: entry.country,
      source: entry.source,
      page: entry.page,
      placeId: entry.placeId,
    },
  });
}

/* The admin half of this file moved to leads.ts when an enquiry became a
   lead with an owner, a place and a status. What is left is the public write:
   the only thing the website itself does. */
