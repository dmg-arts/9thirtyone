/**
 * Who a feedback request is addressed to. One rule, one place.
 *
 * This existed three times before this file did, and the copies had drifted:
 *
 *   - `tools/proxy/Code.gs` `isAddressedTo` is **authoritative**. It decides
 *     what the bundle delivers and it refuses a submission that does not match,
 *     so whatever it says is what actually happens.
 *   - `js/views/analysis.js` built the Completion denominator from a looser
 *     paraphrase, and the difference had a victim: a cadet with a **blank AS
 *     level** was counted as outstanding on every AS-specific request, although
 *     the server never delivered it to them and would have refused it. They sat
 *     permanently in the chase list, which is exactly the population the
 *     completion screen exists to find.
 *   - `js/views/student.js` `candidateRequests` has a third variant. It is
 *     harmless today because the bundle it filters was already filtered by the
 *     server — but it is still a copy that can drift.
 *
 * `Code.gs` already said why this should be one function, about this very rule:
 * *"`isAddressedTo` is reused rather than restated — it is already the one
 * audience rule, mirrored from the client because the client is the thing being
 * guarded against, and a third copy would be a third thing to drift."* The
 * server keeps its own copy by necessity; the client does not need two.
 *
 * **`student.js` has not been folded in yet, on purpose.** Doing so makes the
 * cadet-facing list stricter in direct and local mode, and a change to what a
 * cadet is offered belongs in the semester break with the rest of the submit
 * path — not in a staff-screen release. In proxy mode it is already inert.
 */

/**
 * Mirrors `isAddressedTo` in `tools/proxy/Code.gs` exactly, including the
 * coercions. A named list wins outright; otherwise the AS level has to match,
 * and a missing AS level on either side is **not** a wildcard — `''` matches
 * only `''`, which is what the server enforces.
 *
 * @param {{assignedUsernames?: string[], asClass?: string}} request
 * @param {{username?: string, asClass?: string}} account
 * @returns {boolean}
 */
export function isAddressedTo(request, account) {
  const named = request?.assignedUsernames || [];
  if (named.length) return named.includes(account?.username);
  if (!request?.asClass) return true;
  return String(request.asClass) === String(account?.asClass || '');
}

/**
 * The accounts a request is addressed to, from a list already narrowed to
 * cadets.
 *
 * The caller supplies the cadet list rather than this module reading the roster,
 * because the two callers narrow it differently — and because `recipientsFor`
 * in `Code.gs` makes the same split for the same reason: *"An empty
 * assignedUsernames with an empty asClass addresses everyone on the roster,
 * cadre and commander included, and the link goes to a cadet screen they cannot
 * use."*
 */
export function addressedTo(request, cadets = []) {
  return cadets.filter((account) => isAddressedTo(request, account));
}
