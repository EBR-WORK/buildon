import type { Metadata } from "next";
import EnquiryReceived from "@/components/EnquiryReceived";
import SiteFooter from "@/components/SiteFooter";
import SiteHeader from "@/components/SiteHeader";

/**
 * Where an enquiry lands when JavaScript did not run.
 *
 * Almost nobody sees this page, and that is the point of it. The enquiry form
 * carries `action` and `method="POST"` so a browser can submit it on its own —
 * JavaScript blocked, or a script that failed to load — and a POST needs
 * somewhere to arrive. The API answers that submission with a 303 to here.
 *
 * On the ordinary path the form replaces itself in place with the same two
 * sentences and this page is never reached. Which is why the sentences come
 * from the same dictionary rather than being written again: two copies of one
 * message is one of them going stale.
 *
 * Not indexed. It says nothing to a search engine, and a thank-you page in
 * results is a page people reach without having sent anything.
 */

export const metadata: Metadata = {
  title: "Thank you",
  description: "We have your enquiry.",
  robots: { index: false, follow: true },
};

export default function Page() {
  return (
    <>
      <SiteHeader />
      <main id="main">
        <EnquiryReceived />
      </main>
      <SiteFooter />
    </>
  );
}
